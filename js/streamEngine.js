/**
 * Direct Original-Quality Video Streaming Engine (v2.2)
 *
 * Coordinates with sw.js v2.2 using resource-light selectable memory profiles:
 *   - eco      : 0 MB SW cache (pure HTTP 206 pass-through, zero speculative prefetch)
 *   - balanced : 24 MB LRU cap (default), 4 MB initial / 6 MB chunks, prefetch only while playing
 *   - turbo    : 64 MB LRU cap, 6 MB initial / 12 MB chunks for high-bitrate 4K masters
 *
 * Automatically pauses/aborts idle prefetches on pause, trims memory when the tab is hidden,
 * and clears RAM on page unload.
 */

import { state, emit, STORAGE_KEYS } from './state.js';
import { ensureFreshToken } from './driveApi.js';
import { formatBytes } from './timecode.js';

export const STREAM_PROFILES = {
  eco: {
    id: 'eco',
    label: 'Low Data',
    shortLabel: 'Low Data',
    capLabel: '0 MB cache',
    desc: 'Direct pass-through with zero Service Worker cache or background prefetch.',
    maxBytes: 0,
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    shortLabel: 'Balanced',
    capLabel: '24 MB cap',
    desc: 'Lean 24 MB rolling memory cache. Prefetches only during active playback.',
    maxBytes: 24 * 1024 * 1024,
  },
  turbo: {
    id: 'turbo',
    label: 'Turbo 4K',
    shortLabel: 'Turbo 4K',
    capLabel: '64 MB cap',
    desc: 'Larger 12 MB windows for heavy 50+ Mbps 4K masters. Auto-trims when paused.',
    maxBytes: 64 * 1024 * 1024,
  },
};

let activeBlobUrl = null;
let activeAbortController = null;
let hiddenTrimTimer = null;
let lifecycleBound = false;

export function loadSavedStreamProfile() {
  try {
    const saved = localStorage.getItem(STORAGE_KEYS.streamProfile) || '';
    if (STREAM_PROFILES[saved]) {
      state.streamProfile = saved;
      return saved;
    }
  } catch {}
  state.streamProfile = 'balanced';
  return 'balanced';
}

export function getStreamProfile() {
  return STREAM_PROFILES[state.streamProfile] ? state.streamProfile : 'balanced';
}

export async function setStreamProfile(profile) {
  const next = STREAM_PROFILES[profile] ? profile : 'balanced';
  state.streamProfile = next;
  try {
    localStorage.setItem(STORAGE_KEYS.streamProfile, next);
  } catch {}
  const ctrl = navigator.serviceWorker?.controller;
  if (ctrl) {
    await postMessageWithAck(ctrl, { type: 'SET_PROFILE', profile: next }, 1200);
  }
  updateSwPill();
  emit('stream:profileChanged', next);
  return next;
}

function postMessageWithAck(target, msg, timeoutMs = 2500) {
  return new Promise((resolve) => {
    if (!target) return resolve(null);
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = (ev) => {
      clearTimeout(timer);
      resolve(ev.data || null);
    };
    try {
      target.postMessage(msg, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function getEffectiveApiKey() {
  return (state.guestSession?.apiKey || state.apiKey || window.DRIVEFRAME_CONFIG?.googleApiKey || '').trim();
}

function bindLifecycleResourceGuards() {
  if (lifecycleBound) return;
  lifecycleBound = true;

  // Release idle prefetches right away and flush unused chunks if tab stays backgrounded
  document.addEventListener('visibilitychange', () => {
    clearTimeout(hiddenTrimTimer);
    if (document.visibilityState === 'hidden') {
      syncPlaybackStateToSw(false);
      hiddenTrimTimer = setTimeout(() => {
        if (document.visibilityState === 'hidden') {
          trimStreamCache(0).catch(() => {});
        }
      }, 15_000);
    }
  });

  // Immediately drop RAM chunks & blob object URLs when closing or reloading the tab
  window.addEventListener('pagehide', () => {
    flushStreamCacheSync();
    revokeActiveStream();
  });
}

export async function initStreamEngine() {
  loadSavedStreamProfile();
  bindLifecycleResourceGuards();

  if (!('serviceWorker' in navigator)) {
    state.swReady = false;
    updateSwPill();
    return false;
  }

  navigator.serviceWorker.addEventListener('message', async (event) => {
    const data = event.data || {};
    if (data.type === 'REQUEST_TOKEN' && event.ports?.[0]) {
      const token = state.guestMode ? null : await ensureFreshToken(Boolean(data.forceRefresh));
      event.ports[0].postMessage({
        token: token || null,
        expiresAt: state.tokenExpiresAt || 0,
        apiKey: getEffectiveApiKey(),
        resourceKeys: state.resourceKeys || {},
      });
    }
  });

  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
    reg.update().catch(() => {});
    await navigator.serviceWorker.ready;

    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1400);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
    }

    const ctrl = navigator.serviceWorker.controller || reg.active;
    if (ctrl) {
      const ack = await postMessageWithAck(ctrl, { type: 'PING' });
      state.swReady = Boolean(ack?.ok && navigator.serviceWorker.controller);
      if (state.swReady) {
        await postMessageWithAck(ctrl, { type: 'SET_PROFILE', profile: getStreamProfile() }, 1000);
      }
    } else {
      state.swReady = false;
    }
  } catch (err) {
    console.warn('Service Worker unavailable (will use buffer fallback):', err);
    state.swReady = false;
  }

  updateSwPill();
  return state.swReady;
}

export async function syncTokenToServiceWorker() {
  if (!('serviceWorker' in navigator)) return false;
  const ctrl = navigator.serviceWorker.controller;
  if (!ctrl) return false;
  const apiKey = getEffectiveApiKey();
  const profile = getStreamProfile();
  if (!state.accessToken && !apiKey) {
    await postMessageWithAck(ctrl, { type: 'CLEAR_TOKEN' });
    return true;
  }
  const ack = await postMessageWithAck(ctrl, {
    type: 'SET_TOKEN',
    token: state.accessToken || null,
    expiresAt: state.tokenExpiresAt || 0,
    apiKey,
    resourceKeys: state.resourceKeys || {},
    profile,
  });
  return Boolean(ack?.ok);
}

export function syncPlaybackStateToSw(playing) {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) return;
  try {
    ctrl.postMessage({ type: 'SET_PLAY_STATE', playing: Boolean(playing) });
  } catch {}
}

export async function trimStreamCache(maxAgeMs) {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) return null;
  return postMessageWithAck(ctrl, { type: 'TRIM_CACHE', maxAgeMs }, 1000);
}

export function flushStreamCacheSync() {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) return;
  try {
    ctrl.postMessage({ type: 'CLEAR_CACHE' });
  } catch {}
}

export async function clearStreamCache(keepFileId = null) {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) return;
  await postMessageWithAck(ctrl, { type: 'CLEAR_CACHE', keepFileId }, 1200);
}

export async function getStreamStats() {
  const ctrl = navigator.serviceWorker?.controller;
  if (!ctrl) return null;
  return postMessageWithAck(ctrl, { type: 'GET_STATS' }, 800);
}

export function updateSwPill() {
  const pill = document.getElementById('swStatusPill');
  if (!pill) return;
  const meta = STREAM_PROFILES[getStreamProfile()];
  if (state.localBridgeAvailable) {
    pill.className = 'spec-pill synced resource-trigger-pill';
    pill.innerHTML = `<span class="status-dot"></span><span>Local 206</span>`;
    pill.title = 'Connected to local DriveFrame server with HTTP 206 byte-range streaming';
  } else if (state.swReady) {
    pill.className = `spec-pill ${meta.id === 'eco' ? 'fhd' : 'synced'} resource-trigger-pill`;
    pill.innerHTML = `<span class="status-dot"></span><span>${meta.shortLabel}</span>`;
    pill.title = `Stream & Memory: ${meta.label} (${meta.capLabel}) — click to adjust or clear cache`;
  } else {
    pill.className = 'spec-pill resource-trigger-pill';
    pill.innerHTML = `<span class="status-dot"></span><span>Direct Mode</span>`;
    pill.title = 'Reload once or use HTTPS for adaptive byte-range streaming';
  }
}

export function revokeActiveStream() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (activeBlobUrl) {
    URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
  }
}

/**
 * Build the direct byte-range stream URL for a Google Drive file (or companion rendition).
 * Supports both signed-in OAuth AND zero-login guest API key streaming.
 */
export async function buildDirectDriveUrl(fileMeta, { useApiKeyOnly = false, bypassCache = false } = {}) {
  if (fileMeta.source === 'bridge') {
    const qs = new URLSearchParams({
      size: String(fileMeta.size || 0),
      mime: fileMeta.mimeType || 'video/mp4',
    });
    return `./api/drive/stream/${encodeURIComponent(fileMeta.id)}?${qs}`;
  }

  const apiKey = getEffectiveApiKey();
  if (useApiKeyOnly && !apiKey) return null;

  if (!navigator.serviceWorker?.controller) {
    await initStreamEngine();
  }

  const profile = getStreamProfile();
  const effectiveBypass = Boolean(bypassCache || profile === 'eco');

  if (navigator.serviceWorker?.controller) {
    await syncTokenToServiceWorker();
    const qs = new URLSearchParams({
      mime: fileMeta.mimeType || 'video/mp4',
      profile,
    });
    if (fileMeta.size > 0) qs.set('size', String(fileMeta.size));
    if (fileMeta.resourceKey) qs.set('rk', fileMeta.resourceKey);
    if (useApiKeyOnly) qs.set('mode', 'apikey');
    if (effectiveBypass) qs.set('bypass', '1');
    return `./__drive_stream__/${encodeURIComponent(fileMeta.id)}?${qs}`;
  }

  // Direct API-key <video src> works even without Service Worker (e.g. Incognito/Safari)
  if (useApiKeyOnly && apiKey) {
    return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileMeta.id)}?alt=media&key=${encodeURIComponent(apiKey)}&supportsAllDrives=true&acknowledgeAbuse=true`;
  }

  return null;
}

export async function fetchDriveFileAsBlob(asset, onProgress) {
  revokeActiveStream();
  const token = await ensureFreshToken(false);
  if (!token) throw new Error('AUTH_REQUIRED');

  activeAbortController = new AbortController();
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (asset.resourceKey) {
    headers.set('X-Goog-Drive-Resource-Keys', `${asset.id}/${asset.resourceKey}`);
  }

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(asset.id)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
  const res = await fetch(url, { headers, signal: activeAbortController.signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`Download error (${res.status})`);

  const total = Number(res.headers.get('Content-Length')) || Number(asset.size) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  const startedAt = performance.now();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
    const speed = loaded / elapsedSec;
    const pct = total > 0 ? Math.min(99, (loaded / total) * 100) : 0;
    onProgress?.({
      loaded,
      total,
      pct,
      label:
        total > 0
          ? `Buffering original file: ${formatBytes(loaded)} / ${formatBytes(total)} (${formatBytes(speed)}/s)`
          : `Buffering original file: ${formatBytes(loaded)} (${formatBytes(speed)}/s)`,
    });
  }

  const blob = new Blob(chunks, { type: asset.mimeType || 'video/mp4' });
  activeBlobUrl = URL.createObjectURL(blob);
  emit('stream:buffered', { size: loaded });
  return activeBlobUrl;
}

export function createLocalFileUrl(file) {
  revokeActiveStream();
  activeBlobUrl = URL.createObjectURL(file);
  return activeBlobUrl;
}

export function getPublicDirectDriveUrl(fileMeta) {
  const rk = fileMeta.resourceKey ? `&resourcekey=${encodeURIComponent(fileMeta.resourceKey)}` : '';
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileMeta.id)}&export=download&confirm=t${rk}`;
}

export function getDriveProxyPreviewUrl(asset) {
  const rk = asset.resourceKey ? `&resourcekey=${encodeURIComponent(asset.resourceKey)}` : '';
  return `https://drive.google.com/file/d/${encodeURIComponent(asset.id)}/preview?usp=drivesdk${rk}`;
}
