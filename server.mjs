#!/usr/bin/env node
/**
 * DriveFrame Zero-Dependency Local Server
 *
 * Serves the static DriveFrame app with full HTTP 206 Partial Content byte-range
 * support for local videos, plus optional `--gdrive-cli` bridge mode that reads
 * your signed-in `gdrive` CLI account without needing a Google Cloud OAuth Client.
 *
 * Usage:
 *   node server.mjs [--port 4173] [--gdrive-cli]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = portIdx >= 0 ? Number(args[portIdx + 1]) || 4173 : Number(process.env.PORT) || 4173;
const HOST = args.includes('--host') ? args[args.indexOf('--host') + 1] : '127.0.0.1';
const USE_GDRIVE_CLI = args.includes('--gdrive-cli');
const CACHE_DIR = path.join(os.tmpdir(), 'driveframe_cache');
if (USE_GDRIVE_CLI) fs.mkdirSync(CACHE_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.gs': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const buf = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function serveFileWithRange(req, res, filePath, contentTypeOverride = null) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = contentTypeOverride || MIME[ext] || 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;

  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': ext === '.js' || ext === '.css' || ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
    res.end();
    return true;
  }

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    let start, end;
    if (m[1] === '' && m[2] !== '') {
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return true;
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

async function runGdrive(gdriveArgs) {
  const { stdout } = await execFileAsync('gdrive', gdriveArgs, { maxBuffer: 15 * 1024 * 1024 });
  return JSON.parse(stdout);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  // Health endpoint
  if (url.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      gdriveBridge: USE_GDRIVE_CLI,
      user: USE_GDRIVE_CLI ? { name: 'Google Drive (CLI Bridge)', email: 'Local gdrive session' } : null,
    });
  }

  // Optional gdrive CLI endpoints for local preview without OAuth client setup
  if (USE_GDRIVE_CLI && url.pathname.startsWith('/api/drive/')) {
    try {
      if (url.pathname === '/api/drive/drives') {
        const drives = await runGdrive(['readonly', 'shared-drives', '--json']).catch(() => []);
        return sendJson(res, 200, { drives: Array.isArray(drives) ? drives : drives.drives || [] });
      }
      if (url.pathname === '/api/drive/list') {
        const source = url.searchParams.get('source') || 'all';
        const folderId = url.searchParams.get('folderId') || 'root';
        const search = (url.searchParams.get('search') || '').trim();
        let items = [];
        if (search) {
          items = await runGdrive(['readonly', 'search', '--name-contains', search, '--max', '60', '--json']);
        } else if (source === 'recent') {
          items = await runGdrive(['readonly', 'recent', '--max', '50', '--json']);
        } else if (source === 'starred') {
          items = await runGdrive(['readonly', 'starred', '--json']);
        } else if (source === 'mydrive' || source.startsWith('drive:')) {
          const target = folderId === 'root' ? [] : [folderId];
          items = await runGdrive(['readonly', 'ls', ...target, '--max', '80', '--json']);
        } else {
          items = await runGdrive(['readonly', 'ls', '--max', '80', '--json']);
        }
        const arr = Array.isArray(items) ? items : items.files || [];
        const folders = arr
          .filter((f) => f.mimeType === 'application/vnd.google-apps.folder')
          .map((f) => ({ id: f.id, name: f.name }));
        const videos = arr.filter(
          (f) =>
            (f.mimeType && f.mimeType.startsWith('video/')) ||
            /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(f.name || '')
        );
        return sendJson(res, 200, { folders, videos });
      }
      if (url.pathname.startsWith('/api/drive/file/')) {
        const fileId = decodeURIComponent(url.pathname.slice('/api/drive/file/'.length));
        if (!/^[a-zA-Z0-9_-]{10,}$/.test(fileId)) return sendJson(res, 400, { error: 'Invalid ID' });
        const info = await runGdrive(['readonly', 'info', fileId, '--json']);
        return sendJson(res, 200, info);
      }
      if (url.pathname.startsWith('/api/drive/stream/')) {
        const fileId = decodeURIComponent(url.pathname.slice('/api/drive/stream/'.length));
        if (!/^[a-zA-Z0-9_-]{10,}$/.test(fileId)) return sendJson(res, 400, { error: 'Invalid ID' });
        const mime = url.searchParams.get('mime') || 'video/mp4';
        const cached = path.join(CACHE_DIR, `${fileId}.bin`);
        if (!fs.existsSync(cached)) {
          await execFileAsync('gdrive', ['readonly', 'download', fileId, '--out', cached], {
            maxBuffer: 2 * 1024 * 1024,
          });
        }
        serveFileWithRange(req, res, cached, mime);
        return;
      }
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'gdrive CLI call failed' });
    }
  }

  // Static file server with path traversal protection
  let relPath = decodeURIComponent(url.pathname);
  if (relPath === '/' || relPath === '') relPath = '/index.html';
  const safePath = path.normalize(path.join(__dirname, relPath));
  if (!safePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (serveFileWithRange(req, res, safePath)) return;
  if (serveFileWithRange(req, res, path.join(safePath, 'index.html'))) return;

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`DriveFrame running at http://${HOST}:${PORT}/ (gdrive-cli bridge: ${USE_GDRIVE_CLI ? 'ON' : 'OFF'})`);
});
