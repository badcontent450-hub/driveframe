/**
 * DriveFrame Public Share & Real-Time Comment Relay (Google Apps Script)
 * ----------------------------------------------------------------------
 * Runs 100% inside YOUR own Google Drive account — ZERO external servers,
 * ZERO third-party APIs, ZERO databases, completely free.
 *
 * Allows anyone with a unique DriveFrame Share Link (fileId + shareToken) to:
 *   1. View ALL existing timestamped comments, replies & vector drawings (no login)
 *   2. Post new timestamped comments, drawings & replies live (no login)
 *   3. See new comments in real time across every open viewer tab (including yours)
 *
 * Security:
 *   - Sandboxed strictly to `DriveFrame_Reviews/review_<fileId>.json`
 *   - Requires matching per-video 128-bit `shareToken` (`share.enabled === true`)
 *   - Uses `LockService` so simultaneous anonymous reviewers never overwrite each other
 *   - Guests can ONLY append comments/replies or toggle resolve (cannot delete notes)
 *
 * Deploy once (60 seconds):
 *   1. Open https://script.google.com/home/start -> New project -> name it "DriveFrame Relay"
 *   2. Replace everything in Code.gs with this file and press Ctrl+S (Save)
 *   3. Click Deploy -> New deployment -> Type: Web app
 *        - Execute as: Me (your Gmail)
 *        - Who has access: Anyone
 *   4. Click Deploy -> Authorize access (Advanced -> Go to DriveFrame Relay -> Allow)
 *   5. Copy the Web App URL ending in /exec and paste it into DriveFrame's Share dialog!
 */

const REVIEW_FOLDER_NAME = 'DriveFrame_Reviews';
const MAX_COMMENTS_PER_FILE = 1000;
const MAX_TEXT_LEN = 4000;
const MAX_AUTHOR_LEN = 80;
const MAX_SHAPES_PER_COMMENT = 150;
const VALID_TAGS = {
  fix: true,
  color: true,
  audio: true,
  gfx: true,
  cut: true,
  approved: true,
  note: true,
};

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function isValidId(str) {
  return typeof str === 'string' && /^[a-zA-Z0-9_-]{10,120}$/.test(str);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getReviewFolder() {
  const it = DriveApp.getFoldersByName(REVIEW_FOLDER_NAME);
  return it.hasNext() ? it.next() : null;
}

function findReviewFile(fileId, reviewId) {
  const expectedName = 'review_' + fileId + '.json';

  // Fast path: lookup by reviewId while strictly verifying name + parent folder
  if (isValidId(reviewId)) {
    try {
      const f = DriveApp.getFileById(reviewId);
      if (!f.isTrashed() && f.getName() === expectedName) {
        const parents = f.getParents();
        while (parents.hasNext()) {
          if (parents.next().getName() === REVIEW_FOLDER_NAME) {
            return f;
          }
        }
      }
    } catch (err) {
      // Fall through to folder search
    }
  }

  const folder = getReviewFolder();
  if (!folder) return null;
  const files = folder.getFilesByName(expectedName);
  while (files.hasNext()) {
    const f = files.next();
    if (!f.isTrashed()) return f;
  }
  return null;
}

function sanitizeReviewForGuest(data) {
  const share = data.share || {};
  return {
    version: data.version || 1,
    app: 'DriveFrame',
    fileId: data.fileId || '',
    fileName: data.fileName || 'Shared Video',
    mimeType: data.mimeType || 'video/mp4',
    size: Number(data.size) || 0,
    width: Number(data.width) || 0,
    height: Number(data.height) || 0,
    duration: Number(data.duration) || 0,
    fps: Number(data.fps) || 24,
    status: data.status || 'needs_review',
    updatedAt: data.updatedAt || new Date().toISOString(),
    allowPublicComments: share.allowPublicComments !== false,
    companions: Array.isArray(data.companions) ? data.companions.slice(0, 6) : [],
    comments: Array.isArray(data.comments) ? data.comments : [],
  };
}

function sanitizeShapes(raw) {
  if (!Array.isArray(raw)) return [];
  const allowedTypes = {
    pencil: true,
    highlighter: true,
    arrow: true,
    line: true,
    ellipse: true,
    rect: true,
    spotlight: true,
    pin: true,
    text: true,
  };
  const out = [];
  const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));

  for (let i = 0; i < Math.min(raw.length, MAX_SHAPES_PER_COMMENT); i++) {
    const s = raw[i];
    if (!s || !allowedTypes[s.type]) continue;
    const color = typeof s.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(s.color) ? s.color : '#FF3B5C';
    const width = Math.max(1, Math.min(40, Number(s.width) || 4));
    const id = typeof s.id === 'string' && s.id.length <= 64 ? s.id : 'sh_' + i + '_' + Date.now();

    if (s.type === 'pencil' || s.type === 'highlighter') {
      if (!Array.isArray(s.points) || s.points.length < 2) continue;
      const pts = [];
      for (let j = 0; j < Math.min(s.points.length, 600); j++) {
        pts.push({ x: clamp01(s.points[j].x), y: clamp01(s.points[j].y) });
      }
      out.push({ id, type: s.type, color, width, points: pts });
    } else if (s.type === 'pin') {
      out.push({ id, type: 'pin', color, width, x: clamp01(s.x), y: clamp01(s.y), num: Math.max(1, Math.min(999, Math.floor(Number(s.num) || 1))) });
    } else if (s.type === 'text') {
      const txt = String(s.text || '').trim().slice(0, 140);
      if (!txt) continue;
      out.push({ id, type: 'text', color, width, x: clamp01(s.x), y: clamp01(s.y), text: txt });
    } else {
      out.push({
        id,
        type: s.type,
        color,
        width,
        x1: clamp01(s.x1),
        y1: clamp01(s.y1),
        x2: clamp01(s.x2),
        y2: clamp01(s.y2),
      });
    }
  }
  return out;
}

function makeCacheKey(fileId) {
  return 'df_ts_' + fileId;
}

/**
 * GET endpoint:
 *   ?op=ping
 *   ?op=get&fid=<videoFileId>&st=<shareToken>[&rid=<reviewFileId>][&since=<isoTimestamp>]
 * Note: Never uses Apps Script reserved parameters `c` or `sid`.
 */
function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    const op = String(p.op || 'get');

    if (op === 'ping') {
      const hasFolder = Boolean(getReviewFolder());
      return jsonResponse({
        ok: true,
        service: 'DriveFrameShareRelay',
        version: 1,
        hasReviewFolder: hasFolder,
        serverTime: new Date().toISOString(),
      });
    }

    const fid = String(p.fid || '').trim();
    const rid = String(p.rid || '').trim();
    const st = String(p.st || '').trim();
    const since = String(p.since || '').trim();

    if (!isValidId(fid) || !st || st.length < 8) {
      return jsonResponse({ ok: false, error: 'Invalid share link parameters.' });
    }

    // Fast micro-cache check on `since` for lightweight live polling
    const cache = CacheService.getScriptCache();
    if (since) {
      const cachedMeta = cache.get(makeCacheKey(fid));
      if (cachedMeta) {
        try {
          const parsedMeta = JSON.parse(cachedMeta);
          if (safeEqual(parsedMeta.st, st) && parsedMeta.ts === since) {
            return jsonResponse({ ok: true, unchanged: true, updatedAt: since });
          }
        } catch (err) {}
      }
    }

    const file = findReviewFile(fid, rid);
    if (!file) {
      return jsonResponse({ ok: false, error: 'Shared review not found. Ask the owner to re-click Share.' });
    }

    const data = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
    if (!data.share || data.share.enabled !== true || !safeEqual(data.share.token, st)) {
      return jsonResponse({ ok: false, error: 'This share link is disabled or expired.' });
    }

    const currentTs = String(data.updatedAt || file.getLastUpdated().toISOString());
    try {
      cache.put(makeCacheKey(fid), JSON.stringify({ st: data.share.token, ts: currentTs }), 3);
    } catch (err) {}

    if (since && since === currentTs) {
      return jsonResponse({ ok: true, unchanged: true, updatedAt: currentTs });
    }

    return jsonResponse({
      ok: true,
      unchanged: false,
      reviewId: file.getId(),
      review: sanitizeReviewForGuest(data),
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * POST endpoint (sent as Content-Type: text/plain;charset=utf-8 to avoid CORS preflight):
 * Body JSON:
 *   { fid, rid?, st, action: 'add_comment' | 'add_reply' | 'toggle_resolve', payload: {...} }
 */
function doPost(e) {
  let lock = null;
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '';
    if (!rawBody || rawBody.length > 512 * 1024) {
      return jsonResponse({ ok: false, error: 'Invalid or oversized request body.' });
    }

    const req = JSON.parse(rawBody);
    const fid = String(req.fid || '').trim();
    const rid = String(req.rid || '').trim();
    const st = String(req.st || '').trim();
    const action = String(req.action || '').trim();
    const payload = req.payload || {};

    if (!isValidId(fid) || !st || st.length < 8) {
      return jsonResponse({ ok: false, error: 'Invalid share credentials.' });
    }

    lock = LockService.getScriptLock();
    lock.waitLock(15000);

    const file = findReviewFile(fid, rid);
    if (!file) {
      return jsonResponse({ ok: false, error: 'Shared review not found.' });
    }

    const data = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
    if (!data.share || data.share.enabled !== true || !safeEqual(data.share.token, st)) {
      return jsonResponse({ ok: false, error: 'This share link is disabled or expired.' });
    }
    if (data.share.allowPublicComments === false) {
      return jsonResponse({ ok: false, error: 'Public commenting is turned off for this video.' });
    }

    if (!Array.isArray(data.comments)) data.comments = [];
    const nowIso = new Date().toISOString();

    if (action === 'add_comment') {
      if (data.comments.length >= MAX_COMMENTS_PER_FILE) {
        return jsonResponse({ ok: false, error: 'Comment limit reached for this review.' });
      }
      const text = String(payload.text || '').trim().slice(0, MAX_TEXT_LEN);
      const annotations = sanitizeShapes(payload.annotations);
      if (!text && annotations.length === 0) {
        return jsonResponse({ ok: false, error: 'Comment text or drawing required.' });
      }
      const author = String(payload.author || 'Guest').trim().slice(0, MAX_AUTHOR_LEN) || 'Guest';
      const fps = Number(data.fps) || 24;
      const time = Math.max(0, Number(payload.time) || 0);
      const endTimeRaw = payload.endTime != null ? Number(payload.endTime) : null;
      const endTime = endTimeRaw != null && endTimeRaw > time ? Number(endTimeRaw.toFixed(4)) : null;
      const tag = VALID_TAGS[payload.tag] ? payload.tag : (annotations.length ? 'fix' : 'note');
      const id =
        typeof payload.id === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(payload.id)
          ? payload.id
          : 'cm_g_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);

      // Idempotency guard against duplicate retries
      if (!data.comments.some((c) => c.id === id)) {
        data.comments.push({
          id: id,
          time: Number(time.toFixed(4)),
          endTime: endTime,
          frame: Math.max(0, Math.round(time * fps)),
          author: author,
          isGuest: true,
          tag: tag,
          text: text || 'See frame annotation.',
          createdAt: nowIso,
          resolved: false,
          replies: [],
          annotations: annotations,
        });
      }
    } else if (action === 'add_reply') {
      const targetId = String(payload.commentId || '');
      const text = String(payload.text || '').trim().slice(0, MAX_TEXT_LEN);
      if (!targetId || !text) {
        return jsonResponse({ ok: false, error: 'Reply text required.' });
      }
      const target = data.comments.find((c) => c.id === targetId);
      if (!target) {
        return jsonResponse({ ok: false, error: 'Comment not found.' });
      }
      if (!Array.isArray(target.replies)) target.replies = [];
      const replyId =
        typeof payload.id === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(payload.id)
          ? payload.id
          : 'rp_g_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
      if (!target.replies.some((r) => r.id === replyId)) {
        target.replies.push({
          id: replyId,
          author: String(payload.author || 'Guest').trim().slice(0, MAX_AUTHOR_LEN) || 'Guest',
          isGuest: true,
          text: text,
          createdAt: nowIso,
        });
      }
    } else if (action === 'toggle_resolve') {
      const targetId = String(payload.commentId || '');
      const target = data.comments.find((c) => c.id === targetId);
      if (!target) {
        return jsonResponse({ ok: false, error: 'Comment not found.' });
      }
      target.resolved = typeof payload.resolved === 'boolean' ? payload.resolved : !target.resolved;
    } else {
      return jsonResponse({ ok: false, error: 'Unsupported action.' });
    }

    data.updatedAt = nowIso;
    file.setContent(JSON.stringify(data, null, 2));

    // Invalidate/update poll micro-cache immediately
    try {
      CacheService.getScriptCache().put(
        makeCacheKey(fid),
        JSON.stringify({ st: data.share.token, ts: nowIso }),
        3
      );
    } catch (err) {}

    return jsonResponse({
      ok: true,
      reviewId: file.getId(),
      review: sanitizeReviewForGuest(data),
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    if (lock) {
      try {
        lock.releaseLock();
      } catch (err) {}
    }
  }
}
