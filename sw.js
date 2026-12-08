/**
 * DriveFrame Service Worker — Direct Google Drive Original-Quality Byte-Range Proxy
 *
 * Intercepts same-origin requests to ./__drive_stream__/{fileId} from <video>
 * elements and relays HTTP 206 Partial Content Range requests directly to
 * Google Drive API v3 (files.get?alt=media) with the Authorization: Bearer
 * header. Zero transcoding, zero compression, zero full-file RAM buffering,
 * and same-origin canvas frame capture (no CORS taint for 4K PNG exports).
 */

const SW_VERSION = '1.0.0';
const STREAM_MARKER = '/__drive_stream__/';
const INITIAL_CHUNK_BYTES = 4 * 1024 * 1024;  // 4 MB fast-start probe
const STREAM_CHUNK_BYTES = 14 * 1024 * 1024;  // 14 MB high-bitrate 4K chunks
const MAX_CHUNK_BYTES = 20 * 1024 * 1024;     // 20 MB upper clamp per request

let authState = {
  token: null,
  expiresAt: 0,
  resourceKeys: {},
};

let pendingTokenPromise = null;

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SET_TOKEN') {
    authState.token = data.token || null;
    authState.expiresAt = Number(data.expiresAt) || 0;
    if (data.resourceKeys && typeof data.resourceKeys === 'object') {
      authState.resourceKeys = { ...authState.resourceKeys, ...data.resourceKeys };
    }
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true, version: SW_VERSION });
    }
  } else if (data.type === 'CLEAR_TOKEN') {
    authState = { token: null, expiresAt: 0, resourceKeys: {} };
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
  } else if (data.type === 'PING') {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true, version: SW_VERSION, hasToken: Boolean(authState.token) });
    }
  }
});

async function requestTokenFromClients(forceRefresh = false) {
  if (!forceRefresh && authState.token && Date.now() < authState.expiresAt - 15000) {
    return authState.token;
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
        if (result && result.token) {
          authState.token = result.token;
          authState.expiresAt = Number(result.expiresAt) || Date.now() + 45 * 60 * 1000;
          if (result.resourceKeys) {
            authState.resourceKeys = { ...authState.resourceKeys, ...result.resourceKeys };
          }
          return authState.token;
        }
      }
      return authState.token;
    } finally {
      pendingTokenPromise = null;
    }
  })();

  return pendingTokenPromise;
}

/**
 * Parse an HTTP Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`)
 * and clamp chunk length so multi-GB 4K streams remain snappy and token-refreshable.
 */
function parseAndClampRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;

  const hasTotal = Number.isFinite(totalSize) && totalSize > 0;
  const rawStart = match[1];
  const rawEnd = match[2];

  // Suffix range: bytes=-N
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
    // Unknown total size: pass open-ended range directly to Drive
    return { start, end: null, header: `bytes=${start}-` };
  }

  return { start, end, header: `bytes=${start}-${end}` };
}

async function fetchDriveStream(fileId, params, request, token) {
  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
  const headers = new Headers();
  headers.set('Authorization', `Bearer ${token}`);

  const rk = params.get('rk') || authState.resourceKeys[fileId];
  if (rk) {
    headers.set('X-Goog-Drive-Resource-Keys', `${fileId}/${rk}`);
  }

  const totalSize = Number(params.get('size')) || 0;
  const incomingRange = request.headers.get('Range');
  const parsedRange = parseAndClampRange(incomingRange, totalSize);

  if (parsedRange && parsedRange.invalid) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${parsedRange.totalSize}` },
    });
  }

  if (parsedRange && parsedRange.header) {
    headers.set('Range', parsedRange.header);
  }

  const fetchInit = {
    method: 'GET',
    headers,
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
  };
  if (request.signal) {
    fetchInit.signal = request.signal;
  }

  const upstream = await fetch(driveUrl, fetchInit);
  return { upstream, parsedRange, totalSize };
}

async function handleStreamRequest(request, url) {
  const idx = url.pathname.indexOf(STREAM_MARKER);
  const fileId = decodeURIComponent(url.pathname.slice(idx + STREAM_MARKER.length)).split('/')[0];
  if (!fileId) {
    return new Response('Missing Drive file ID', { status: 400 });
  }

  const params = url.searchParams;
  const declaredMime = params.get('mime') || 'video/mp4';
  const declaredSize = Number(params.get('size')) || 0;

  // Fast HEAD response using known file metadata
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

  let token = await requestTokenFromClients(false);
  if (!token) {
    return new Response('Google Drive authorization required', { status: 401 });
  }

  try {
    let res = await fetchDriveStream(fileId, params, request, token);
    if (res instanceof Response) return res;

    // Retry once with forced token refresh on 401
    if (res.upstream.status === 401) {
      token = await requestTokenFromClients(true);
      if (token) {
        res = await fetchDriveStream(fileId, params, request, token);
        if (res instanceof Response) return res;
      }
    }

    const { upstream, parsedRange, totalSize } = res;

    if (!upstream.ok && upstream.status !== 206) {
      const errText = await upstream.text().catch(() => upstream.statusText);
      return new Response(errText || 'Google Drive stream error', {
        status: upstream.status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const upstreamMime = upstream.headers.get('Content-Type');
    const contentType =
      upstreamMime && upstreamMime !== 'application/octet-stream' && !upstreamMime.startsWith('text/')
        ? upstreamMime
        : declaredMime;

    const outHeaders = new Headers();
    outHeaders.set('Content-Type', contentType);
    outHeaders.set('Accept-Ranges', 'bytes');
    outHeaders.set('Cache-Control', 'no-store');
    outHeaders.set('X-DriveFrame-Stream', 'original-direct');

    if (upstream.status === 206) {
      const upstreamCR = upstream.headers.get('Content-Range');
      if (upstreamCR) {
        outHeaders.set('Content-Range', upstreamCR);
      } else if (parsedRange && parsedRange.start !== null && parsedRange.end !== null && totalSize > 0) {
        outHeaders.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
      }

      const upstreamCL = upstream.headers.get('Content-Length');
      if (upstreamCL) {
        outHeaders.set('Content-Length', upstreamCL);
      } else if (parsedRange && parsedRange.start !== null && parsedRange.end !== null) {
        outHeaders.set('Content-Length', String(parsedRange.end - parsedRange.start + 1));
      }
    } else {
      const upstreamCL = upstream.headers.get('Content-Length');
      if (upstreamCL) {
        outHeaders.set('Content-Length', upstreamCL);
      } else if (totalSize > 0) {
        outHeaders.set('Content-Length', String(totalSize));
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return new Response(null, { status: 499, statusText: 'Client Closed Request' });
    }
    return new Response(`Stream proxy error: ${err?.message || err}`, { status: 502 });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.includes(STREAM_MARKER)) {
    event.respondWith(handleStreamRequest(event.request, url));
  }
});
