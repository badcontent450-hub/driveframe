/**
 * Direct Original-Quality Video Streaming Engine
 *
 * 1. Primary (4K/1080p multi-GB): Registers ./sw.js Service Worker and loads
 *    ./__drive_stream__/{fileId}?size=...&mime=... so <video> sends native
 *    HTTP 206 Partial Content byte-range requests with zero RAM bloat and zero
 *    compression.
 * 2. Fallback A (No SW / Private Mode): Streaming fetch() into Blob with live
 *    MB/s progress readout (supports original 4K/1080p playback).
 * 3. Fallback B (Non-browser codecs like ProRes/DNxHR): Google Drive /preview
 *    embed iframe toggle.
 * 4. Local / Google Drive for Desktop (G:\My Drive\...): Instant objectURL.
 */

import { state, emit } from './state.js';
import { ensureFreshToken } from './driveApi.js';
import { formatBytes } from './timecode.js';

let activeBlobUrl = null;
let activeAbortController = null;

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

export async function initStreamEngine() {
  if (!('serviceWorker' in navigator)) {
    state.swReady = false;
    updateSwPill();
    return false;
  }

  // Listen for token refresh requests when the browser wakes up an idle SW
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const data = event.data || {};
    if (data.type === 'REQUEST_TOKEN' && event.ports?.[0]) {
      const token = await ensureFreshToken(Boolean(data.forceRefresh));
      event.ports[0].postMessage({
        token: token || null,
        expiresAt: state.tokenExpiresAt || 0,
        resourceKeys: state.resourceKeys || {},
      });
    }
  });

  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    await navigator.serviceWorker.ready;

    // If first-ever visit, wait briefly for clients.claim() to attach controller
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
  if (!state.accessToken) {
    await postMessageWithAck(ctrl, { type: 'CLEAR_TOKEN' });
    return true;
  }
  const ack = await postMessageWithAck(ctrl, {
    type: 'SET_TOKEN',
    token: state.accessToken,
    expiresAt: state.tokenExpiresAt,
    resourceKeys: state.resourceKeys || {},
  });
  return Boolean(ack?.ok);
}

function updateSwPill() {
  const pill = document.getElementById('swStatusPill');
  if (!pill) return;
  if (state.localBridgeAvailable) {
    pill.className = 'spec-pill synced';
    pill.innerHTML = `<span class="status-dot"></span><span>Local Bridge 206</span>`;
    pill.title = 'Connected to local DriveFrame server with HTTP 206 byte-range streaming';
  } else if (state.swReady) {
    pill.className = 'spec-pill synced';
    pill.innerHTML = `<span class="status-dot"></span><span>Direct 4K Engine</span>`;
    pill.title = 'Service Worker active — streams original 4K/1080p directly via HTTP 206 Range requests';
  } else {
    pill.className = 'spec-pill';
    pill.innerHTML = `<span class="status-dot"></span><span>Buffer / Local Mode</span>`;
    pill.title = 'Reload once or use HTTPS for Service Worker zero-memory streaming';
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
 * Build the direct byte-range stream URL for a Google Drive file.
 */
export async function buildDirectDriveUrl(asset) {
  if (asset.source === 'bridge') {
    const qs = new URLSearchParams({
      size: String(asset.size || 0),
      mime: asset.mimeType || 'video/mp4',
    });
    return `./api/drive/stream/${encodeURIComponent(asset.id)}?${qs}`;
  }

  if (!navigator.serviceWorker?.controller) {
    await initStreamEngine();
  }
  if (!navigator.serviceWorker?.controller) {
    return null;
  }
  await syncTokenToServiceWorker();
  const qs = new URLSearchParams({
    mime: asset.mimeType || 'video/mp4',
  });
  if (asset.size > 0) qs.set('size', String(asset.size));
  if (asset.resourceKey) qs.set('rk', asset.resourceKey);
  return `./__drive_stream__/${encodeURIComponent(asset.id)}?${qs}`;
}

/**
 * Fallback: Fetch full original binary from Google Drive with progress events into a Blob URL.
 */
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
  const res = await fetch(url, { headers, signal: activeAbortController.signal });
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
      label: total > 0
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

export function getDriveProxyPreviewUrl(asset) {
  const rk = asset.resourceKey ? `&resourcekey=${encodeURIComponent(asset.resourceKey)}` : '';
  return `https://drive.google.com/file/d/${encodeURIComponent(asset.id)}/preview?usp=drivesdk${rk}`;
}
