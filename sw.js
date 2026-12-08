/**
 * DriveFrame Service Worker v2.0 — Turbo Read-Ahead Byte-Range Streaming Engine
 *
 * Eliminates micro-buffering on high-bitrate 4K (50–120 Mbps) & 1080p Google Drive videos:
 *   - Larger adaptive chunks (8 MB fast-start probe, 24 MB streaming windows)
 *   - Progressive shared chunk cache (join in-flight prefetches with 0ms wait!)
 *   - Rolling 2-chunk (48 MB) read-ahead prefetch pipeline ahead of playhead
 *   - Bounded 96 MB LRU cache for instant (<1ms) backward frame stepping & In/Out loops
 *   - Smart seek cancellation (aborts stale prefetches on far timeline jumps)
 *   - Supports both OAuth Bearer (owner/signed-in) AND restricted Drive API Key (zero-login guests)
 *   - Same-origin stream URL keeps <canvas> untainted for full-res 4K PNG exports
 */

const SW_VERSION = '2.0.0';
const STREAM_MARKER = '/__drive_stream__/';

const INITIAL_CHUNK_BYTES = 8 * 1024 * 1024;   // 8 MB fast initial burst
const STREAM_CHUNK_BYTES = 24 * 1024 * 1024;   // 24 MB sequential chunks (fewer round-trips)
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;      // 32 MB max single range window
const MAX_CACHE_BYTES = 96 * 1024 * 1024;      // Hard 96 MB RAM cap
const SEEK_ABORT_DIST = 64 * 1024 * 1024;      // Cancel prefetches >64 MB from latest seek
const PREFETCH_COUNT = 2;                      // Keep 2 upcoming chunks (48 MB) hot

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

// Runtime telemetry reported to page HUD
let activeFileId = null;
let streamStats = {
  hits: 0,
  misses: 0,
  prefetches: 0,
  lastBps: 0,
};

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
            const view = part.subarray(sliceStart, sliceEnd);
            pos += view.byteLength;
            entry.lastUsed = ++lruClock;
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
    if (event.ports?.[0]) {
      event.ports[0].postMessage({ ok: true, version: SW_VERSION });
    }
  } else if (data.type === 'CLEAR_TOKEN') {
    authState = { token: null, expiresAt: 0, apiKey: authState.apiKey || '', resourceKeys: {} };
    clearAllCache();
    if (event.ports?.[0]) event.ports[0].postMessage({ ok: true });
  } else if (data.type === 'CLEAR_CACHE') {
    clearAllCache(data.keepFileId || null);
    streamStats = { hits: 0, misses: 0, prefetches: 0, lastBps: 0 };
    if (event.ports?.[0]) event.ports[0].postMessage({ ok: true });
  } else if (data.type === 'GET_STATS') {
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
        cachedBytes: getCacheBytes(),
        chunkCount: chunkCache.size,
        ...streamStats,
      });
    }
  } else if (data.type === 'PING') {
    if (event.ports?.[0]) {
      event.ports[0].postMessage({
        ok: true,
        version: SW_VERSION,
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
      throw Object.assign(new Error('Google Drive authorization required'), { status: 401 });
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
      const err = new Error(errText || `Google Drive stream error (${upstream.status})`);
      err.status = upstream.status;
      throw err;
    }

    const upstreamMime = upstream.headers.get('Content-Type');
    const contentType =
      upstreamMime && upstreamMime !== 'application/octet-stream' && !upstreamMime.startsWith('text/')
        ? upstreamMime
        : mime;

    const entry = {
      key,
      fileId,
      start,
      end,
      totalSize,
      expectedSize,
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
    };

    chunkCache.set(key, entry);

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
            notifyWaiters(entry);
          }
        }
        entry.done = true;
        const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
        if (entry.received >= 512 * 1024) {
          streamStats.lastBps = Math.round(entry.received / elapsedSec);
        }
        notifyWaiters(entry);
      } catch (err) {
        entry.error = err;
        chunkCache.delete(key);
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
 * Trigger rolling background read-ahead prefetches immediately after the active window.
 */
function schedulePrefetchAhead({ fileId, afterByte, totalSize, mime, rk, useApiKeyOnly }) {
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
  const declaredMime = params.get('mime') || 'video/mp4';
  const declaredSize = Number(params.get('size')) || 0;
  const rk = params.get('rk') || null;
  const useApiKeyOnly = params.get('mode') === 'apikey';
  const urlKey = params.get('ak') || '';
  if (urlKey && !authState.apiKey) authState.apiKey = urlKey;

  // Flush old video's prefetch cache automatically on video switch
  if (activeFileId && activeFileId !== fileId) {
    clearAllCache(fileId);
    streamStats = { hits: 0, misses: 0, prefetches: 0, lastBps: 0 };
  }
  activeFileId = fileId;

  if (request.method === 'HEAD' && declaredSize > 0) {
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
  const parsedRange = parseAndClampRange(incomingRange, declaredSize);

  if (parsedRange?.invalid) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${parsedRange.totalSize}` },
    });
  }

  // Known totalSize + valid bounded range -> use Turbo Progressive Cache + Read-Ahead!
  if (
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
      const serveEnd = hit.serveEnd;
      const bodyStream = createSliceStream(hit.entry, reqStart, serveEnd, request.signal);
      if (!isTinyProbe) {
        schedulePrefetchAhead({
          fileId,
          afterByte: hit.entry.end + 1,
          totalSize: declaredSize,
          mime: declaredMime,
          rk,
          useApiKeyOnly,
        });
      }
      return new Response(bodyStream, {
        status: 206,
        headers: {
          'Content-Type': hit.entry.contentType || declaredMime,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${reqStart}-${serveEnd}/${declaredSize}`,
          'Content-Length': String(serveEnd - reqStart + 1),
          'Cache-Control': 'no-store',
          'X-DriveFrame-Cache': hit.entry.done ? 'HIT-MEM' : 'HIT-INFLIGHT',
        },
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

      const serveEnd = Math.min(reqEnd, entry.end);
      const bodyStream = createSliceStream(entry, reqStart, serveEnd, request.signal);

      // Kick off next 48 MB read-ahead immediately while current chunk plays!
      if (!isTinyProbe && reqStart < declaredSize - 2 * 1024 * 1024) {
        schedulePrefetchAhead({
          fileId,
          afterByte: entry.end + 1,
          totalSize: declaredSize,
          mime: declaredMime,
          rk,
          useApiKeyOnly,
        });
      }

      return new Response(bodyStream, {
        status: 206,
        headers: {
          'Content-Type': entry.contentType || declaredMime,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${reqStart}-${serveEnd}/${declaredSize}`,
          'Content-Length': String(serveEnd - reqStart + 1),
          'Cache-Control': 'no-store',
          'X-DriveFrame-Cache': 'MISS',
        },
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        return new Response(null, { status: 499, statusText: 'Client Closed Request' });
      }
      return new Response(err?.message || 'Drive stream error', {
        status: err?.status || 502,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  }

  // Fallback pass-through when totalSize is unknown or no Range header supplied
  try {
    const auth = await requestAuthFromClients(false, useApiKeyOnly);
    if ((!useApiKeyOnly && !auth.token && !auth.apiKey) || (useApiKeyOnly && !auth.apiKey)) {
      return new Response('Google Drive authorization required', { status: 401 });
    }
    const spec = buildDriveUpstream(fileId, rk, parsedRange?.header || null, auth, useApiKeyOnly);
    const upstream = await fetch(spec.driveUrl, {
      method: 'GET',
      headers: spec.headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: request.signal,
    });
    const outHeaders = new Headers();
    const uMime = upstream.headers.get('Content-Type');
    outHeaders.set(
      'Content-Type',
      uMime && uMime !== 'application/octet-stream' && !uMime.startsWith('text/') ? uMime : declaredMime
    );
    outHeaders.set('Accept-Ranges', 'bytes');
    outHeaders.set('Cache-Control', 'no-store');
    if (upstream.headers.get('Content-Range')) {
      outHeaders.set('Content-Range', upstream.headers.get('Content-Range'));
    }
    if (upstream.headers.get('Content-Length')) {
      outHeaders.set('Content-Length', upstream.headers.get('Content-Length'));
    }
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  } catch (err) {
    if (err?.name === 'AbortError') return new Response(null, { status: 499 });
    return new Response(`Stream proxy error: ${err?.message || err}`, { status: 502 });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.includes(STREAM_MARKER)) {
    event.respondWith(handleStreamRequest(event.request, url));
  }
});
