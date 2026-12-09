/**
 * DriveFrame Service Worker v2.2 — Resource-Light Adaptive Byte-Range Streaming Engine
 *
 * Minimizes RAM, browser cache, and idle bandwidth while keeping 4K/1080p playback smooth:
 *   - 3 selectable memory profiles (synced via message & query param across SW wakeups):
 *       * eco      : 0 MB SW cache — pure HTTP 206 pass-through, zero speculative prefetch
 *       * balanced : 24 MB LRU cap (default), 4 MB start / 6 MB chunks, prefetch while playing only
 *       * turbo    : 64 MB LRU cap, 6 MB start / 12 MB chunks for very high-bitrate 4K masters
 *   - Aborts unattached background prefetches immediately on pause or tab hide
 *   - Lazily prunes expired idle chunks (no persistent background interval blocking SW sleep)
 *   - Cache-Control: no-store prevents duplicating multi-GB video slices into browser disk cache
 *   - Upstream Content-Range reconciliation, ?bypass=1 pass-through & structured error telemetry
 */

const SW_VERSION = '2.2.0';
const STREAM_MARKER = '/__drive_stream__/';

const STREAM_PROFILES = {
  eco: {
    initialChunk: 2 * 1024 * 1024,
    streamChunk: 4 * 1024 * 1024,
    maxChunk: 8 * 1024 * 1024,
    maxCache: 0,
    seekAbortDist: 8 * 1024 * 1024,
    prefetchCount: 0,
    ttlMs: 0,
  },
  balanced: {
    initialChunk: 4 * 1024 * 1024,
    streamChunk: 6 * 1024 * 1024,
    maxChunk: 12 * 1024 * 1024,
    maxCache: 24 * 1024 * 1024,
    seekAbortDist: 20 * 1024 * 1024,
    prefetchCount: 1,
    ttlMs: 25_000,
  },
  turbo: {
    initialChunk: 6 * 1024 * 1024,
    streamChunk: 12 * 1024 * 1024,
    maxChunk: 20 * 1024 * 1024,
    maxCache: 64 * 1024 * 1024,
    seekAbortDist: 36 * 1024 * 1024,
    prefetchCount: 1,
    ttlMs: 45_000,
  },
};

let activeProfile = 'balanced';
let INITIAL_CHUNK_BYTES = STREAM_PROFILES.balanced.initialChunk;
let STREAM_CHUNK_BYTES = STREAM_PROFILES.balanced.streamChunk;
let MAX_CHUNK_BYTES = STREAM_PROFILES.balanced.maxChunk;
let MAX_CACHE_BYTES = STREAM_PROFILES.balanced.maxCache;
let SEEK_ABORT_DIST = STREAM_PROFILES.balanced.seekAbortDist;
let PREFETCH_COUNT = STREAM_PROFILES.balanced.prefetchCount;
let CHUNK_TTL_MS = STREAM_PROFILES.balanced.ttlMs;
let isPlaying = false;

let authState = {
  token: null,
  expiresAt: 0,
  apiKey: '',
  resourceKeys: {},
};

let pendingTokenPromise = null;
let lruClock = 0;

// Map key: `${fileId}:${start}-${end}` -> ProgressiveChunkEntry
const chunkCache = new Map();
// Deduplicate concurrent fetch() calls for the same byte window before headers resolve
const inFlightStarts = new Map();

// Runtime telemetry reported to page HUD & error diagnostics
let activeFileId = null;
let lastError = null; // { fileId, status, reason, message, at }
let streamStats = {
  hits: 0,
  misses: 0,
  prefetches: 0,
  lastBps: 0,
  okResponses: 0,
};

function recordStreamError(fileId, status, rawText) {
  let reason = status === 401 ? 'auth_required' : status === 429 ? 'rate_limit' : '';
  let message = String(rawText || '').trim();
  if (message.startsWith('{')) {
    try {
      const parsed = JSON.parse(message);
      const errObj = parsed?.error || {};
      if (errObj.message) message = String(errObj.message);
      if (Array.isArray(errObj.errors) && errObj.errors[0]?.reason) {
        reason = String(errObj.errors[0].reason);
      }
    } catch {}
  }
  lastError = {
    fileId: fileId || activeFileId || '',
    status: Number(status) || 0,
    reason,
    message: message.slice(0, 260),
    at: Date.now(),
  };
}

function applyStreamProfile(name) {
  const key = STREAM_PROFILES[name] ? name : 'balanced';
  if (key === activeProfile && MAX_CACHE_BYTES === STREAM_PROFILES[key].maxCache) return key;
  const p = STREAM_PROFILES[key];
  activeProfile = key;
  INITIAL_CHUNK_BYTES = p.initialChunk;
  STREAM_CHUNK_BYTES = p.streamChunk;
  MAX_CHUNK_BYTES = p.maxChunk;
  MAX_CACHE_BYTES = p.maxCache;
  SEEK_ABORT_DIST = p.seekAbortDist;
  PREFETCH_COUNT = p.prefetchCount;
  CHUNK_TTL_MS = p.ttlMs;
  if (MAX_CACHE_BYTES === 0) {
    abortIdlePrefetches();
    pruneExpiredChunks(0);
  } else {
    evictLruIfNeeded(0);
  }
  return activeProfile;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function clearAllCache(keepFileId = null) {
  for (const [key, entry] of chunkCache.entries()) {
    if (keepFileId && entry.fileId === keepFileId) continue;
    try {
      entry.controller?.abort();
    } catch {}
    chunkCache.delete(key);
  }
  for (const key of inFlightStarts.keys()) {
    if (keepFileId && key.startsWith(`${keepFileId}:`)) continue;
    inFlightStarts.delete(key);
  }
}

function abortIdlePrefetches() {
  for (const [key, entry] of chunkCache.entries()) {
    if (!entry.done && entry.activeReaders === 0) {
      try {
        entry.controller?.abort();
      } catch {}
      chunkCache.delete(key);
    }
  }
}

function pruneExpiredChunks(maxAgeMs = CHUNK_TTL_MS) {
  const now = Date.now();
  for (const [key, entry] of chunkCache.entries()) {
    if (entry.activeReaders > 0) continue;
    if (maxAgeMs <= 0 || now - (entry.touchedAt || 0) >= maxAgeMs) {
      try {
        if (!entry.done) entry.controller?.abort();
      } catch {}
      chunkCache.delete(key);
    }
  }
}

function getCacheBytes() {
  let total = 0;
  for (const entry of chunkCache.values()) {
    total += entry.done ? entry.received : Math.max(entry.received, entry.expectedSize);
  }
  return total;
}

function evictLruIfNeeded(incomingBytes = 0, protectEntry = null) {
  while (getCacheBytes() + incomingBytes > MAX_CACHE_BYTES && chunkCache.size > 0) {
    let oldestKey = null;
    let oldestScore = Infinity;
    for (const [key, entry] of chunkCache.entries()) {
      if (entry === protectEntry || entry.activeReaders > 0) continue;
      // Slightly favor keeping the initial MP4 header & EOF moov index warm
      const isHeaderOrTail =
        entry.start === 0 || (entry.totalSize > 0 && entry.end >= entry.totalSize - 1);
      const score = entry.lastUsed + (isHeaderOrTail ? 6 : 0);
      if (score < oldestScore) {
        oldestScore = score;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    const victim = chunkCache.get(oldestKey);
    try {
      victim?.controller?.abort();
    } catch {}
    chunkCache.delete(oldestKey);
  }
}

function abortDistantPrefetches(fileId, anchorByte) {
  for (const [key, entry] of chunkCache.entries()) {
    if (entry.fileId !== fileId) continue;
    if (entry.done || entry.activeReaders > 0) continue;
    const dist = Math.min(Math.abs(entry.start - anchorByte), Math.abs(entry.end - anchorByte));
    if (dist > SEEK_ABORT_DIST) {
      try {
        entry.controller?.abort();
      } catch {}
      chunkCache.delete(key);
    }
  }
}

function notifyWaiters(entry) {
  const list = entry.waiters;
  if (!list.length) return;
  entry.waiters = [];
  for (const fn of list) {
    try {
      fn();
    } catch {}
  }
}

function findCoveringEntry(fileId, reqStart, reqEnd) {
  let best = null;
  for (const entry of chunkCache.values()) {
    if (entry.fileId !== fileId || entry.error) continue;
    if (entry.start <= reqStart && entry.end >= reqStart) {
      // Exact full coverage preferred; otherwise prefix coverage (serves immediately up to entry.end!)
      if (entry.end >= reqEnd) {
        entry.lastUsed = ++lruClock;
        return { entry, serveEnd: reqEnd, full: true };
      }
      if (!best || entry.end > best.entry.end) {
        best = { entry, serveEnd: entry.end, full: false };
      }
    }
  }
  if (best) best.entry.lastUsed = ++lruClock;
  return best;
}

/**
 * Create a zero-copy ReadableStream over `[reqStart .. reqEnd]` from a live or completed
 * ProgressiveChunkEntry. Emits already-buffered bytes immediately (<1ms), then streams
 * remaining bytes as network packets arrive.
 */
function createSliceStream(entry, reqStart, reqEnd, requestSignal) {
  const startOffset = reqStart - entry.start;
  const endExclusive = reqEnd - entry.start + 1;
  let pos = startOffset;
  let partIdx = 0;
  let partBase = 0;
  let closed = false;

  entry.activeReaders++;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    entry.activeReaders = Math.max(0, entry.activeReaders - 1);
  };

  if (requestSignal) {
    requestSignal.addEventListener(
      'abort',
      () => {
        cleanup();
        notifyWaiters(entry);
      },
      { once: true }
    );
  }

  return new ReadableStream({
    async pull(controller) {
      while (!closed) {
        if (requestSignal?.aborted) {
          cleanup();
          try {
            controller.close();
          } catch {}
          return;
        }

        if (pos >= endExclusive) {
          cleanup();
          controller.close();
          return;
        }

        if (entry.received > pos) {
          // Advance partIdx to the chunk containing `pos`
          while (partIdx < entry.parts.length && partBase + entry.parts[partIdx].byteLength <= pos) {
            partBase += entry.parts[partIdx].byteLength;
            partIdx++;
          }
          if (partIdx < entry.parts.length) {
            const part = entry.parts[partIdx];
            const sliceStart = pos - partBase;
            const remainingWanted = endExclusive - pos;
            const sliceEnd = Math.min(part.byteLength, sliceStart + remainingWanted);
            const view = part.slice(sliceStart, sliceEnd);
            pos += view.byteLength;
            entry.lastUsed = ++lruClock;
            entry.touchedAt = Date.now();
            controller.enqueue(view);
            if (pos >= endExclusive) {
              cleanup();
              controller.close();
            }
            return;
          }
        }

        if (entry.error) {
          const err = entry.error;
          cleanup();
          controller.error(err);
          return;
        }

        if (entry.done) {
          cleanup();
          controller.close();
          return;
        }

        await new Promise((resolve) => entry.waiters.push(resolve));
      }
      try {
        controller.close();
      } catch {}
    },
    cancel() {
      cleanup();
    },
  });
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SET_TOKEN') {
    authState.token = data.token || null;
    authState.expiresAt = Number(data.expiresAt) || 0;
    if (typeof data.apiKey === 'string') authState.apiKey = data.apiKey.trim();
    if (data.resourceKeys && typeof data.resourceKeys === 'object') {
      authState.resourceKeys = { ...authState.resourceKeys, ...data.resourceKeys };
    }
    if (data.profile) applyStreamProfile(data.profile);
    lastError = null;
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
        profile: activeProfile,
        maxCacheBytes: MAX_CACHE_BYTES,
      });
    }
  } else if (data.type === 'SET_PROFILE') {
    const applied = applyStreamProfile(data.profile);
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
        profile: applied,
        maxCacheBytes: MAX_CACHE_BYTES,
        cachedBytes: getCacheBytes(),
      });
    }
  } else if (data.type === 'SET_PLAY_STATE') {
    isPlaying = Boolean(data.playing);
    if (!isPlaying) {
      abortIdlePrefetches();
    }
    if (event.ports?.[0]) {
      event.ports[0].postMessage({ ok: true, isPlaying, cachedBytes: getCacheBytes() });
    }
  } else if (data.type === 'TRIM_CACHE') {
    abortIdlePrefetches();
    const age = data.maxAgeMs !== undefined ? Number(data.maxAgeMs) : CHUNK_TTL_MS;
    pruneExpiredChunks(Number.isFinite(age) ? age : CHUNK_TTL_MS);
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        cachedBytes: getCacheBytes(),
        chunkCount: chunkCache.size,
      });
    }
  } else if (data.type === 'CLEAR_TOKEN') {
    authState = { token: null, expiresAt: 0, apiKey: authState.apiKey || '', resourceKeys: {} };
    clearAllCache();
    isPlaying = false;
    lastError = null;
    streamStats = { hits: 0, misses: 0, prefetches: 0, lastBps: 0, okResponses: 0 };
    if (event.ports?.[0]) event.ports[0].postMessage({ ok: true });
  } else if (data.type === 'CLEAR_CACHE') {
    clearAllCache(data.keepFileId || null);
    if (!data.keepFileId) isPlaying = false;
    lastError = null;
    streamStats = { hits: 0, misses: 0, prefetches: 0, lastBps: 0, okResponses: 0 };
    if (event.ports?.[0]) event.ports[0].postMessage({ ok: true, cachedBytes: getCacheBytes() });
  } else if (data.type === 'GET_STATS') {
    pruneExpiredChunks(CHUNK_TTL_MS);
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
        profile: activeProfile,
        maxCacheBytes: MAX_CACHE_BYTES,
        isPlaying,
        cachedBytes: getCacheBytes(),
        chunkCount: chunkCache.size,
        ...streamStats,
        lastError,
      });
    }
  } else if (data.type === 'PING') {
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
        profile: activeProfile,
        maxCacheBytes: MAX_CACHE_BYTES,
        hasToken: Boolean(authState.token),
        hasApiKey: Boolean(authState.apiKey),
      });
    }
  }
});

async function requestAuthFromClients(forceRefresh = false, useApiKeyOnly = false) {
  if (!forceRefresh && useApiKeyOnly && authState.apiKey) {
    return { token: null, apiKey: authState.apiKey };
  }
  if (!forceRefresh && authState.token && Date.now() < authState.expiresAt - 15000) {
    return { token: authState.token, apiKey: authState.apiKey };
  }
  if (pendingTokenPromise) return pendingTokenPromise;

  pendingTokenPromise = (async () => {
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        const result = await new Promise((resolve) => {
          const channel = new MessageChannel();
          const timer = setTimeout(() => resolve(null), 6000);
          channel.port1.onmessage = (ev) => {
            clearTimeout(timer);
            resolve(ev.data || null);
          };
          try {
            client.postMessage({ type: 'REQUEST_TOKEN', forceRefresh }, [channel.port2]);
          } catch {
            clearTimeout(timer);
            resolve(null);
          }
        });
        if (result) {
          if (result.token) {
            authState.token = result.token;
            authState.expiresAt = Number(result.expiresAt) || Date.now() + 45 * 60 * 1000;
          }
          if (typeof result.apiKey === 'string' && result.apiKey.trim()) {
            authState.apiKey = result.apiKey.trim();
          }
          if (result.resourceKeys) {
            authState.resourceKeys = { ...authState.resourceKeys, ...result.resourceKeys };
          }
          if (authState.token || authState.apiKey) {
            return { token: authState.token, apiKey: authState.apiKey };
          }
        }
      }
      return { token: authState.token, apiKey: authState.apiKey };
    } finally {
      pendingTokenPromise = null;
    }
  })();

  return pendingTokenPromise;
}

/**
 * Parse an HTTP Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`)
 * and size windows for smooth high-bitrate 4K streaming.
 */
function parseAndClampRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;

  const hasTotal = Number.isFinite(totalSize) && totalSize > 0;
  const rawStart = match[1];
  const rawEnd = match[2];

  if (rawStart === '' && rawEnd !== '') {
    const suffix = parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    if (hasTotal) {
      const start = Math.max(0, totalSize - suffix);
      const end = totalSize - 1;
      return { start, end, header: `bytes=${start}-${end}` };
    }
    return { start: null, end: null, header: `bytes=-${suffix}` };
  }

  const start = parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0) return null;
  if (hasTotal && start >= totalSize) {
    return { invalid: true, totalSize };
  }

  let end;
  if (rawEnd !== '') {
    end = parseInt(rawEnd, 10);
    if (!Number.isFinite(end) || end < start) return null;
    if (hasTotal) end = Math.min(end, totalSize - 1);
    if (end - start + 1 > MAX_CHUNK_BYTES) {
      end = start + MAX_CHUNK_BYTES - 1;
    }
  } else if (hasTotal) {
    const chunk = start === 0 ? INITIAL_CHUNK_BYTES : STREAM_CHUNK_BYTES;
    end = Math.min(start + chunk - 1, totalSize - 1);
  } else {
    return { start, end: null, header: `bytes=${start}-` };
  }

  return { start, end, header: `bytes=${start}-${end}` };
}

function buildDriveUpstream(fileId, rk, rangeHeader, auth, useApiKeyOnly = false) {
  let driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
  const headers = new Headers();

  if (!useApiKeyOnly && auth.token) {
    headers.set('Authorization', `Bearer ${auth.token}`);
  } else if (auth.apiKey) {
    driveUrl += `&key=${encodeURIComponent(auth.apiKey)}`;
  }

  const keyVal = rk || authState.resourceKeys[fileId];
  if (keyVal) {
    headers.set('X-Goog-Drive-Resource-Keys', `${fileId}/${keyVal}`);
  }
  if (rangeHeader) {
    headers.set('Range', rangeHeader);
  }
  return { driveUrl, headers };
}

/**
 * Start downloading `[start .. end]` from Google Drive into a cached ProgressiveChunkEntry.
 */
async function startCachedChunk({ fileId, start, end, totalSize, mime, rk, useApiKeyOnly, isPrefetch = false }) {
  const key = `${fileId}:${start}-${end}`;
  const existing = chunkCache.get(key);
  if (existing && !existing.error) {
    existing.lastUsed = ++lruClock;
    return existing;
  }
  if (inFlightStarts.has(key)) {
    const shared = await inFlightStarts.get(key);
    if (shared && !shared.error) return shared;
  }

  const startPromise = (async () => {
    const expectedSize = end - start + 1;
    evictLruIfNeeded(expectedSize);
    if (isPrefetch && getCacheBytes() + expectedSize > MAX_CACHE_BYTES) {
      return null;
    }

    let auth = await requestAuthFromClients(false, useApiKeyOnly);
    if ((!useApiKeyOnly && !auth.token && !auth.apiKey) || (useApiKeyOnly && !auth.apiKey)) {
      const msg = 'Google Drive session expired — please sign in again.';
      if (!isPrefetch) recordStreamError(fileId, 401, msg);
      throw Object.assign(new Error(msg), { status: 401 });
    }

    const controller = new AbortController();
    const rangeHdr = `bytes=${start}-${end}`;
    const startedAt = Date.now();

    let reqSpec = buildDriveUpstream(fileId, rk, rangeHdr, auth, useApiKeyOnly);
    let upstream = await fetch(reqSpec.driveUrl, {
      method: 'GET',
      headers: reqSpec.headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });

    if (upstream.status === 401 && !useApiKeyOnly) {
      auth = await requestAuthFromClients(true, false);
      if (auth.token) {
        reqSpec = buildDriveUpstream(fileId, rk, rangeHdr, auth, false);
        upstream = await fetch(reqSpec.driveUrl, {
          method: 'GET',
          headers: reqSpec.headers,
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
      }
    }

    if (!upstream.ok && upstream.status !== 206) {
      const errText = await upstream.text().catch(() => upstream.statusText);
      if (!isPrefetch) recordStreamError(fileId, upstream.status, errText);
      const err = new Error(errText || `Google Drive stream error (${upstream.status})`);
      err.status = upstream.status;
      throw err;
    }

    const upstreamMime = (upstream.headers.get('Content-Type') || '').trim();
    const lowerMime = upstreamMime.toLowerCase();
    if (lowerMime.startsWith('application/json') || lowerMime.startsWith('text/html')) {
      const errText = await upstream.text().catch(() => '');
      const errStatus = upstream.status === 200 || upstream.status === 206 ? 502 : upstream.status;
      if (!isPrefetch) {
        recordStreamError(
          fileId,
          errStatus,
          errText || `Google Drive returned ${upstreamMime} instead of video bytes.`
        );
      }
      const err = new Error(errText || `Unexpected upstream content type: ${upstreamMime}`);
      err.status = errStatus;
      throw err;
    }

    const contentType =
      upstreamMime && upstreamMime !== 'application/octet-stream' && !lowerMime.startsWith('text/')
        ? upstreamMime
        : mime;

    // Reconcile actual byte range & total size from upstream so stale cached sizes never break Content-Range
    let actualStart = start;
    let actualEnd = end;
    let actualTotal = totalSize;
    const crHeader = upstream.headers.get('Content-Range');
    const crMatch = crHeader && /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(crHeader.trim());
    if (crMatch) {
      actualStart = parseInt(crMatch[1], 10);
      actualEnd = parseInt(crMatch[2], 10);
      if (crMatch[3] !== '*') {
        const parsedTotal = parseInt(crMatch[3], 10);
        if (Number.isFinite(parsedTotal) && parsedTotal > 0) actualTotal = parsedTotal;
      }
    } else if (upstream.status === 200) {
      const cl = parseInt(upstream.headers.get('Content-Length') || '0', 10);
      actualStart = 0;
      if (Number.isFinite(cl) && cl > 0) {
        actualEnd = cl - 1;
        actualTotal = cl;
      }
    }
    const actualExpectedSize = Math.max(0, actualEnd - actualStart + 1);
    const cacheKey = `${fileId}:${actualStart}-${actualEnd}`;

    lastError = null;
    streamStats.okResponses++;

    const entry = {
      key: cacheKey,
      fileId,
      start: actualStart,
      end: actualEnd,
      totalSize: actualTotal,
      expectedSize: actualExpectedSize,
      contentType,
      status: upstream.status,
      parts: [],
      received: 0,
      done: false,
      error: null,
      waiters: [],
      activeReaders: 0,
      controller,
      isPrefetch,
      lastUsed: ++lruClock,
      touchedAt: Date.now(),
    };

    chunkCache.set(cacheKey, entry);

    // Pump upstream ReadableStream into `entry.parts` asynchronously
    const reader = upstream.body?.getReader();
    if (!reader) {
      entry.done = true;
      notifyWaiters(entry);
      return entry;
    }

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            entry.parts.push(value);
            entry.received += value.byteLength;
            entry.touchedAt = Date.now();
            notifyWaiters(entry);
          }
        }
        entry.done = true;
        entry.touchedAt = Date.now();
        const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
        if (entry.received >= 512 * 1024) {
          streamStats.lastBps = Math.round(entry.received / elapsedSec);
        }
        notifyWaiters(entry);
      } catch (err) {
        if (err?.name !== 'AbortError' && !isPrefetch) {
          recordStreamError(fileId, 502, err?.message || 'Google Drive stream interrupted');
        }
        entry.error = err;
        chunkCache.delete(cacheKey);
        notifyWaiters(entry);
      }
    })();

    return entry;
  })();

  inFlightStarts.set(key, startPromise);
  try {
    return await startPromise;
  } finally {
    inFlightStarts.delete(key);
  }
}

/**
 * Trigger rolling background read-ahead prefetches ONLY during active playback
 * so pausing on a frame never wastes internet bandwidth or RAM.
 */
function schedulePrefetchAhead({ fileId, afterByte, totalSize, mime, rk, useApiKeyOnly }) {
  if (!isPlaying || PREFETCH_COUNT <= 0 || MAX_CACHE_BYTES <= 0) return;
  if (!totalSize || afterByte >= totalSize) return;
  // Don't prefetch when probing the very end of the file (MP4 moov atom lookup)
  if (totalSize - afterByte < 512 * 1024) return;

  let cursor = afterByte;
  for (let i = 0; i < PREFETCH_COUNT; i++) {
    if (cursor >= totalSize) break;
    const nextStart = cursor;
    const nextEnd = Math.min(nextStart + STREAM_CHUNK_BYTES - 1, totalSize - 1);
    cursor = nextEnd + 1;

    const key = `${fileId}:${nextStart}-${nextEnd}`;
    const already = findCoveringEntry(fileId, nextStart, nextStart);
    if (already || inFlightStarts.has(key)) continue;

    // Only prefetch if cache headroom allows without thrashing active chunks
    const nextLen = nextEnd - nextStart + 1;
    if (nextLen > MAX_CACHE_BYTES * 0.45) break;

    streamStats.prefetches++;
    startCachedChunk({
      fileId,
      start: nextStart,
      end: nextEnd,
      totalSize,
      mime,
      rk,
      useApiKeyOnly,
      isPrefetch: true,
    }).catch(() => {
      // Quietly ignore cancelled/failed background prefetch
    });
  }
}

async function handleStreamRequest(request, url) {
  const idx = url.pathname.indexOf(STREAM_MARKER);
  const fileId = decodeURIComponent(url.pathname.slice(idx + STREAM_MARKER.length)).split('/')[0];
  if (!fileId) return new Response('Missing Drive file ID', { status: 400 });

  const params = url.searchParams;
  const urlProfile = params.get('profile');
  if (urlProfile && STREAM_PROFILES[urlProfile]) {
    applyStreamProfile(urlProfile);
  }
  pruneExpiredChunks(CHUNK_TTL_MS);

  const declaredMime = params.get('mime') || 'video/mp4';
  const declaredSize = Number(params.get('size')) || 0;
  const rk = params.get('rk') || null;
  const useApiKeyOnly = params.get('mode') === 'apikey';
  const bypassCache = params.get('bypass') === '1' || MAX_CACHE_BYTES <= 0;
  const urlKey = params.get('ak') || '';
  if (urlKey && !authState.apiKey) authState.apiKey = urlKey;

  // Flush old video's prefetch cache automatically on video switch
  if (activeFileId && activeFileId !== fileId) {
    clearAllCache(fileId);
    lastError = null;
    streamStats = { hits: 0, misses: 0, prefetches: 0, lastBps: 0, okResponses: 0 };
  }
  activeFileId = fileId;

  if (request.method === 'HEAD' && !bypassCache && declaredSize > 0) {
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': declaredMime,
        'Content-Length': String(declaredSize),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      },
    });
  }

  const incomingRange = request.headers.get('Range');
  const parsedRange = parseAndClampRange(incomingRange, bypassCache ? 0 : declaredSize);

  if (parsedRange?.invalid) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${parsedRange.totalSize}` },
    });
  }

  // Known totalSize + valid bounded range (and not bypassing cache) -> use Turbo Progressive Cache + Read-Ahead!
  if (
    !bypassCache &&
    declaredSize > 0 &&
    parsedRange &&
    parsedRange.start !== null &&
    parsedRange.end !== null &&
    parsedRange.end - parsedRange.start + 1 <= MAX_CHUNK_BYTES
  ) {
    const reqStart = parsedRange.start;
    const reqEnd = parsedRange.end;
    const isTinyProbe = reqEnd - reqStart + 1 <= 2048;

    abortDistantPrefetches(fileId, reqStart);

    // 1. Check in-memory / in-flight cache hit!
    const hit = findCoveringEntry(fileId, reqStart, reqEnd);
    if (hit) {
      streamStats.hits++;
      const isFull200 = hit.entry.status === 200 && reqStart === 0;
      const serveEnd = isFull200 ? hit.entry.end : hit.serveEnd;
      const resolvedTotal = hit.entry.totalSize || declaredSize;
      const bodyStream = createSliceStream(hit.entry, reqStart, serveEnd, request.signal);
      // Only prefetch sequential windows after initial t=0 header probe completes
      if (!isTinyProbe && !isFull200 && reqStart > 0 && reqStart < resolvedTotal - 2 * 1024 * 1024) {
        schedulePrefetchAhead({
          fileId,
          afterByte: hit.entry.end + 1,
          totalSize: resolvedTotal,
          mime: declaredMime,
          rk,
          useApiKeyOnly,
        });
      }
      const resHeaders = {
        'Content-Type': hit.entry.contentType || declaredMime,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(Math.max(0, serveEnd - reqStart + 1)),
        'Cache-Control': 'no-store',
        'X-DriveFrame-Cache': hit.entry.done ? 'HIT-MEM' : 'HIT-INFLIGHT',
      };
      if (!isFull200) {
        resHeaders['Content-Range'] = `bytes ${reqStart}-${serveEnd}/${resolvedTotal}`;
      }
      return new Response(bodyStream, {
        status: isFull200 ? 200 : 206,
        headers: resHeaders,
      });
    }

    // 2. Cache miss: fetch full smooth window (even if browser asks small sequential open range)
    streamStats.misses++;
    const fetchEnd = isTinyProbe
      ? reqEnd
      : Math.min(
          Math.max(reqEnd, reqStart + (reqStart === 0 ? INITIAL_CHUNK_BYTES : STREAM_CHUNK_BYTES) - 1),
          declaredSize - 1
        );

    try {
      const entry = await startCachedChunk({
        fileId,
        start: reqStart,
        end: fetchEnd,
        totalSize: declaredSize,
        mime: declaredMime,
        rk,
        useApiKeyOnly,
        isPrefetch: false,
      });

      const resolvedTotal = entry.totalSize || declaredSize;
      if (reqStart < entry.start || reqStart > entry.end) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${resolvedTotal}` },
        });
      }

      const isFull200 = entry.status === 200 && reqStart === 0;
      const serveEnd = isFull200 ? entry.end : Math.min(reqEnd, entry.end);
      const bodyStream = createSliceStream(entry, reqStart, serveEnd, request.signal);

      // Only prefetch when reqStart > 0 (never on initial reqStart === 0 probe — avoids 3x burst & moov-at-EOF waste)
      if (!isTinyProbe && !isFull200 && reqStart > 0 && reqStart < resolvedTotal - 2 * 1024 * 1024) {
        schedulePrefetchAhead({
          fileId,
          afterByte: entry.end + 1,
          totalSize: resolvedTotal,
          mime: declaredMime,
          rk,
          useApiKeyOnly,
        });
      }

      const resHeaders = {
        'Content-Type': entry.contentType || declaredMime,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(Math.max(0, serveEnd - reqStart + 1)),
        'Cache-Control': 'no-store',
        'X-DriveFrame-Cache': 'MISS',
      };
      if (!isFull200) {
        resHeaders['Content-Range'] = `bytes ${reqStart}-${serveEnd}/${resolvedTotal}`;
      }
      return new Response(bodyStream, {
        status: isFull200 ? 200 : 206,
        headers: resHeaders,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        return new Response(null, { status: 499, statusText: 'Client Closed Request' });
      }
      if (!lastError || Date.now() - lastError.at > 2000 || lastError.fileId !== fileId) {
        recordStreamError(fileId, err?.status || 502, err?.message || 'Drive stream error');
      }
      return new Response(err?.message || 'Drive stream error', {
        status: err?.status || 502,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  }

  // Fallback / ?bypass=1 direct pass-through (also handles unknown totalSize or un-ranged requests)
  try {
    let auth = await requestAuthFromClients(false, useApiKeyOnly);
    if ((!useApiKeyOnly && !auth.token && !auth.apiKey) || (useApiKeyOnly && !auth.apiKey)) {
      const msg = 'Google Drive session expired — please sign in again.';
      recordStreamError(fileId, 401, msg);
      return new Response(msg, {
        status: 401,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const upstreamRange = parsedRange?.header || incomingRange || null;
    let spec = buildDriveUpstream(fileId, rk, upstreamRange, auth, useApiKeyOnly);
    let upstream = await fetch(spec.driveUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: spec.headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: request.signal,
    });

    if (upstream.status === 401 && !useApiKeyOnly) {
      auth = await requestAuthFromClients(true, false);
      if (auth.token) {
        spec = buildDriveUpstream(fileId, rk, upstreamRange, auth, false);
        upstream = await fetch(spec.driveUrl, {
          method: request.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: spec.headers,
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          signal: request.signal,
        });
      }
    }

    if (!upstream.ok && upstream.status !== 206) {
      const errText = await upstream.text().catch(() => upstream.statusText);
      recordStreamError(fileId, upstream.status, errText);
      return new Response(errText || `Google Drive stream error (${upstream.status})`, {
        status: upstream.status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const uMime = (upstream.headers.get('Content-Type') || '').trim();
    const lowerMime = uMime.toLowerCase();
    if (lowerMime.startsWith('application/json') || lowerMime.startsWith('text/html')) {
      const errText = await upstream.text().catch(() => '');
      const errStatus = upstream.status === 200 || upstream.status === 206 ? 502 : upstream.status;
      recordStreamError(
        fileId,
        errStatus,
        errText || `Google Drive returned ${uMime} instead of video bytes.`
      );
      return new Response(errText || `Unexpected upstream content type: ${uMime}`, {
        status: errStatus,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    lastError = null;
    streamStats.okResponses++;

    const outHeaders = new Headers();
    outHeaders.set(
      'Content-Type',
      uMime && uMime !== 'application/octet-stream' && !lowerMime.startsWith('text/') ? uMime : declaredMime
    );
    outHeaders.set('Accept-Ranges', 'bytes');
    outHeaders.set('Cache-Control', 'no-store');
    outHeaders.set('X-DriveFrame-Cache', bypassCache ? 'BYPASS' : 'PASSTHROUGH');
    if (upstream.status === 206 && upstream.headers.get('Content-Range')) {
      outHeaders.set('Content-Range', upstream.headers.get('Content-Range'));
    }
    if (upstream.headers.get('Content-Length')) {
      outHeaders.set('Content-Length', upstream.headers.get('Content-Length'));
    }
    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    if (err?.name === 'AbortError') return new Response(null, { status: 499 });
    recordStreamError(fileId, 502, err?.message || String(err));
    return new Response(`Stream proxy error: ${err?.message || err}`, {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.includes(STREAM_MARKER)) {
    event.respondWith(handleStreamRequest(event.request, url));
  }
});
