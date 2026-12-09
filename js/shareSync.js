/**
 * DriveFrame Public Share Links, Compressed Snapshots, Conflict-Free Merge,
 * Google Apps Script Zero-Login Relay Client & Real-Time Live Polling.
 */

import { state, emit, saveRelayUrl, saveApiKey, showToast } from './state.js';
import {
  isSignedIn,
  ensurePublicReadPermission,
  getFilePublicStatus,
  getDriveFileModifiedTime,
  loadReviewFromDrive,
} from './driveApi.js';
import { syncTokenToServiceWorker } from './streamEngine.js';
import { getCanonicalAppUrl } from './setupModal.js';
import { formatTimecode } from './timecode.js';

const POLL_STEPS_MS = [5000, 8000, 14000, 22000, 30000];
const VISIBILITY_POLL_COOLDOWN_MS = 2500;
const MAX_SNAPSHOT_HASH_CHARS = 28000;

let pollTimer = null;
let pollInFlight = false;
let pollStepIdx = 0;
let lastPollAt = 0;
let lastDriveModTime = null;
let cachedScriptSource = '';
let saveReviewHandler = null;
let buildPayloadHandler = null;
let onRemoteMergeHandler = null;

function cloneObj(val) {
  return typeof structuredClone === 'function' ? structuredClone(val) : JSON.parse(JSON.stringify(val));
}

/* ==========================================================================
   SHARE TOKENS & STRICT GOOGLE APPS SCRIPT RELAY VALIDATION
   ========================================================================== */

export function generateShareToken() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Extract strict deployment ID (`AKfycb...`) from a Google Apps Script `/exec` URL.
 * Rejects `/dev` test URLs and arbitrary third-party hosts to prevent URL-injected relays.
 */
export function extractRelayDeployId(urlOrId) {
  const raw = String(urlOrId || '').trim();
  if (!raw) return null;
  if (/^[a-zA-Z0-9_-]{24,160}$/.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (u.hostname !== 'script.google.com') return null;
    const m = /^\/macros\/(?:u\/\d+\/)?s\/([a-zA-Z0-9_-]{24,160})\/exec\/?$/.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function buildRelayUrlFromDeployId(deployId) {
  const clean = String(deployId || '').trim();
  if (!/^[a-zA-Z0-9_-]{24,160}$/.test(clean)) return '';
  return `https://script.google.com/macros/s/${clean}/exec`;
}

export function normalizeRelayUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return { ok: true, url: '', deployId: '' };
  if (/\/dev\/?(\?.*)?$/.test(raw)) {
    return {
      ok: false,
      error: 'Use the deployed /exec URL (Deploy → New deployment → Web app), not the /dev test URL.',
    };
  }
  const deployId = extractRelayDeployId(raw);
  if (!deployId) {
    return {
      ok: false,
      error: 'Expected a Google Apps Script Web App URL like https://script.google.com/macros/s/AKfycb.../exec',
    };
  }
  return { ok: true, url: buildRelayUrlFromDeployId(deployId), deployId };
}

export function getActiveRelayUrl() {
  if (window.DRIVEFRAME_TEST_RELAY) return window.DRIVEFRAME_TEST_RELAY;
  if (state.guestSession?.relayUrl) return state.guestSession.relayUrl;
  return state.shareRelayUrl || '';
}

/**
 * Basic format validation for a Google Cloud Browser API Key (`AIza...`).
 * Intended strictly for read-only, HTTP-referrer-restricted Drive API keys.
 */
export function isValidGoogleApiKey(input) {
  return /^AIza[0-9A-Za-z_-]{25,60}$/.test(String(input || '').trim());
}

export function getActiveApiKey() {
  const candidate =
    state.guestSession?.apiKey || state.apiKey || window.DRIVEFRAME_CONFIG?.googleApiKey || '';
  const clean = String(candidate).trim();
  return isValidGoogleApiKey(clean) ? clean : '';
}

/* ==========================================================================
   DEFLATE-RAW URL SNAPSHOT ENCODER / DECODER (ZERO-SETUP FALLBACK)
   ========================================================================== */

function bytesToBase64Url(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function readStreamBytes(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function stripPrivateFieldsForSnapshot(payload) {
  return {
    v: 1,
    fileId: payload.fileId || '',
    fileName: payload.fileName || 'Shared Video',
    mimeType: payload.mimeType || 'video/mp4',
    size: Number(payload.size) || 0,
    width: Number(payload.width) || 0,
    height: Number(payload.height) || 0,
    duration: Number(payload.duration) || 0,
    fps: Number(payload.fps) || 24,
    status: payload.status || 'needs_review',
    updatedAt: payload.updatedAt || new Date().toISOString(),
    allowPublicComments: payload.share?.allowPublicComments !== false,
    companions: Array.isArray(payload.companions) ? payload.companions.slice(0, 6) : [],
    comments: (payload.comments || []).map((c) => ({
      id: c.id,
      time: c.time,
      endTime: c.endTime ?? null,
      frame: c.frame,
      author: c.author,
      isGuest: Boolean(c.isGuest),
      tag: c.tag || 'note',
      text: c.text,
      createdAt: c.createdAt,
      resolved: Boolean(c.resolved),
      replies: (c.replies || []).map((r) => ({
        id: r.id,
        author: r.author,
        isGuest: Boolean(r.isGuest),
        text: r.text,
        createdAt: r.createdAt,
      })),
      annotations: c.annotations || [],
    })),
  };
}

export async function encodeReviewSnapshot(payload) {
  const compact = stripPrivateFieldsForSnapshot(payload);
  const rawBytes = new TextEncoder().encode(JSON.stringify(compact));

  try {
    if (typeof CompressionStream === 'function') {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const compressed = await readStreamBytes(cs.readable);
      const encoded = 'z.' + bytesToBase64Url(compressed);
      return encoded.length <= MAX_SNAPSHOT_HASH_CHARS ? encoded : null;
    }
  } catch {
    // Fallback to raw base64url
  }

  const plain = 'u.' + bytesToBase64Url(rawBytes);
  return plain.length <= MAX_SNAPSHOT_HASH_CHARS ? plain : null;
}

export async function decodeReviewSnapshot(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  try {
    if (encoded.startsWith('z.') && typeof DecompressionStream === 'function') {
      const bytes = base64UrlToBytes(encoded.slice(2));
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const out = await readStreamBytes(ds.readable);
      return JSON.parse(new TextDecoder().decode(out));
    }
    if (encoded.startsWith('u.')) {
      const bytes = base64UrlToBytes(encoded.slice(2));
      return JSON.parse(new TextDecoder().decode(bytes));
    }
  } catch (err) {
    console.warn('Could not decode share snapshot:', err);
  }
  return null;
}

export function extractSnapshotFromHash(hashStr = location.hash) {
  if (!hashStr) return null;
  const clean = hashStr.replace(/^#/, '');
  const m = /(?:^|&)snap=([^&]+)/.exec(clean);
  return m ? decodeURIComponent(m[1]) : null;
}

/* ==========================================================================
   CONFLICT-FREE COMMENT & REPLY MERGER
   ========================================================================== */

export function mergeReviewComments(localComments = [], remoteComments = [], deletedIds = new Set(), preferRemoteFlags = true) {
  const byId = new Map();
  const localIds = new Set(localComments.map((c) => c.id));
  const localReplyCounts = new Map(localComments.map((c) => [c.id, (c.replies || []).length]));
  const newFromOthers = [];

  for (const lc of localComments) {
    if (deletedIds.has(lc.id)) continue;
    byId.set(lc.id, cloneObj(lc));
  }

  for (const rc of remoteComments) {
    if (!rc || !rc.id || deletedIds.has(rc.id)) continue;
    const existing = byId.get(rc.id);
    if (!existing) {
      byId.set(rc.id, cloneObj(rc));
      if (!localIds.has(rc.id)) {
        newFromOthers.push({ type: 'comment', comment: rc });
      }
    } else {
      // Merge replies deterministically by id
      const repMap = new Map();
      for (const r of existing.replies || []) repMap.set(r.id, r);
      for (const r of rc.replies || []) {
        if (!repMap.has(r.id)) {
          repMap.set(r.id, r);
          if ((localReplyCounts.get(rc.id) ?? 0) < repMap.size) {
            newFromOthers.push({ type: 'reply', comment: rc, reply: r });
          }
        }
      }
      existing.replies = [...repMap.values()].sort(
        (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
      );
      if (preferRemoteFlags) {
        existing.resolved = Boolean(rc.resolved);
      }
      if (!existing.annotations?.length && rc.annotations?.length) {
        existing.annotations = cloneObj(rc.annotations);
      }
      existing.pushedToDrive = Boolean(existing.pushedToDrive || rc.pushedToDrive);
    }
  }

  const merged = [...byId.values()];
  return { merged, newFromOthers };
}

/* ==========================================================================
   GOOGLE APPS SCRIPT RELAY CLIENT (SIMPLE CORS — NO PREFLIGHT!)
   ========================================================================== */

export async function pingShareRelay(relayUrl) {
  const u = new URL(relayUrl);
  u.searchParams.set('op', 'ping');
  u.searchParams.set('_t', String(Date.now()));
  const res = await fetch(u.toString(), {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error(data?.error || 'Relay ping failed');
  return data;
}

export async function fetchPublicReviewViaRelay({ relayUrl, fileId, reviewId = '', shareToken, since = '' }) {
  const u = new URL(relayUrl);
  u.searchParams.set('op', 'get');
  u.searchParams.set('fid', fileId);
  u.searchParams.set('st', shareToken);
  if (reviewId) u.searchParams.set('rid', reviewId);
  if (since) u.searchParams.set('since', since);
  u.searchParams.set('_t', String(Date.now()));

  const res = await fetch(u.toString(), {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error(data?.error || 'Could not load shared review');
  return data;
}

export async function postPublicActionViaRelay({ relayUrl, fileId, reviewId = '', shareToken, action, payload }) {
  const res = await fetch(relayUrl, {
    method: 'POST',
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
    // IMPORTANT: text/plain avoids CORS OPTIONS preflight (Apps Script only supports GET & POST)
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      fid: fileId,
      rid: reviewId || '',
      st: shareToken,
      action,
      payload,
    }),
  });
  if (!res.ok) throw new Error(`Relay HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error(data?.error || 'Failed to save comment');
  return data;
}

/* ==========================================================================
   REAL-TIME LIVE POLLING (4s INTERVAL, AUTO-PAUSES WHEN TAB HIDDEN)
   ========================================================================== */

export function configureShareHandlers({ saveReviewNow, buildReviewPayload, onRemoteReviewMerged }) {
  saveReviewHandler = saveReviewNow;
  buildPayloadHandler = buildReviewPayload;
  onRemoteMergeHandler = onRemoteReviewMerged;
}

export function stopLiveSync() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  state.liveSyncActive = false;
  pollStepIdx = 0;
  lastDriveModTime = null;
}

function scheduleNextPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!state.liveSyncActive || document.visibilityState !== 'visible' || navigator.onLine === false) {
    return;
  }
  const delay = POLL_STEPS_MS[Math.min(pollStepIdx, POLL_STEPS_MS.length - 1)];
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    if (!state.liveSyncActive || document.visibilityState !== 'visible' || navigator.onLine === false) return;
    await pollOnce();
    scheduleNextPoll();
  }, delay);
}

export function resetLiveSyncBackoff() {
  pollStepIdx = 0;
  if (state.liveSyncActive) scheduleNextPoll();
}

export function startLiveSync() {
  stopLiveSync();
  if (!state.asset) return;

  const isGuestRelay = Boolean(state.guestMode && state.guestSession?.mode === 'relay' && state.guestSession?.relayUrl);
  const isOwnerShared = Boolean(
    !state.guestMode && state.asset.source === 'drive' && isSignedIn() && state.driveReviewFileId && state.shareConfig?.enabled
  );

  if (!isGuestRelay && !isOwnerShared) return;

  state.liveSyncActive = true;
  pollStepIdx = 0;
  scheduleNextPoll();
}

export async function pollOnce() {
  if (pollInFlight || !state.asset || state.view !== 'review') return false;
  if (state.syncState === 'saving' || navigator.onLine === false) return false;
  pollInFlight = true;
  lastPollAt = Date.now();
  let hadUpdate = false;

  try {
    if (state.guestMode && state.guestSession?.mode === 'relay' && state.guestSession?.relayUrl) {
      const gs = state.guestSession;
      const resp = await fetchPublicReviewViaRelay({
        relayUrl: gs.relayUrl,
        fileId: gs.fileId,
        reviewId: gs.reviewId || '',
        shareToken: gs.shareToken,
        since: state.reviewUpdatedAt || '',
      });
      if (!resp.unchanged && resp.review && state.asset?.id === gs.fileId) {
        if (resp.reviewId) gs.reviewId = resp.reviewId;
        gs.allowPublicComments = resp.review.allowPublicComments !== false;
        hadUpdate = applyMergedRemoteReview(resp.review);
      }
    } else if (!state.guestMode && state.asset.source === 'drive' && isSignedIn() && state.driveReviewFileId) {
      const mod = await getDriveFileModifiedTime(state.driveReviewFileId);
      if (mod && mod !== lastDriveModTime) {
        const isFirst = lastDriveModTime === null;
        lastDriveModTime = mod;
        if (!isFirst) {
          const loaded = await loadReviewFromDrive(state.asset.id, state.driveReviewFileId);
          if (loaded?.review && state.asset?.id === loaded.review.fileId) {
            if (loaded.review.updatedAt !== state.reviewUpdatedAt) {
              hadUpdate = applyMergedRemoteReview(loaded.review);
            }
          }
        }
      }
    }
    pollStepIdx = hadUpdate ? 0 : Math.min(pollStepIdx + 1, POLL_STEPS_MS.length - 1);
  } catch {
    // Transient polling error — back off gracefully instead of hammering network
    pollStepIdx = Math.min(pollStepIdx + 1, POLL_STEPS_MS.length - 1);
  } finally {
    pollInFlight = false;
  }
  return hadUpdate;
}

export function noteLocalSaveTimestamp(iso) {
  state.reviewUpdatedAt = iso;
  lastDriveModTime = null; // refresh mod baseline on next poll
  resetLiveSyncBackoff();
}

function applyMergedRemoteReview(remote) {
  const { merged, newFromOthers } = mergeReviewComments(
    state.comments,
    remote.comments || [],
    state.localDeletedIds,
    true
  );

  const statusChanged = remote.status && remote.status !== state.reviewStatus;
  const changed =
    newFromOthers.length > 0 ||
    statusChanged ||
    merged.length !== state.comments.length ||
    JSON.stringify(merged.map((c) => [c.id, c.resolved, (c.replies || []).length])) !==
      JSON.stringify(state.comments.map((c) => [c.id, c.resolved, (c.replies || []).length]));

  state.reviewUpdatedAt = remote.updatedAt || state.reviewUpdatedAt;

  if (!changed) return false;

  state.comments = merged;
  if (statusChanged) state.reviewStatus = remote.status;

  onRemoteMergeHandler?.(remote, newFromOthers);

  if (newFromOthers.length === 1) {
    const item = newFromOthers[0];
    if (item.type === 'comment') {
      const tc = formatTimecode(item.comment.time, state.fps, 'smpte', true);
      showToast(`New comment from ${item.comment.author} @ ${tc}`, 'info', 3600);
    } else if (item.type === 'reply') {
      showToast(`${item.reply.author} replied to a note`, 'info', 3000);
    }
  } else if (newFromOthers.length > 1) {
    showToast(`${newFromOthers.length} new review updates synced`, 'info', 3200);
  }
  return true;
}

/* ==========================================================================
   BUILD UNIQUE PUBLIC SHARE URL (LIVE RELAY OR COMPRESSED SNAPSHOT)
   ========================================================================== */

export async function buildShareUrl({ includeTimestamp = false, forceSnapshot = false } = {}) {
  const base = getCanonicalAppUrl();
  const u = new URL(base);

  if (!state.asset) return u.toString();

  if (state.asset.source === 'demo') {
    u.searchParams.set('demo', state.asset.id);
    if (includeTimestamp && state.currentTime > 0.1) u.searchParams.set('t', state.currentTime.toFixed(2));
    return u.toString();
  }

  u.searchParams.set('fileId', state.asset.id);
  if (state.asset.resourceKey) u.searchParams.set('rk', state.asset.resourceKey);

  const rid = state.driveReviewFileId || state.guestSession?.reviewId || '';
  if (rid) u.searchParams.set('rid', rid);

  const st = state.shareConfig?.token || state.guestSession?.shareToken || '';
  if (st) u.searchParams.set('st', st);

  u.searchParams.set('share', '1');

  const relayUrl = getActiveRelayUrl();
  const deployId = extractRelayDeployId(relayUrl);
  const configDeployId = extractRelayDeployId(window.DRIVEFRAME_CONFIG?.shareRelayUrl || '');
  if (deployId && deployId !== configDeployId) {
    u.searchParams.set('ry', deployId);
  }

  const activeKey = getActiveApiKey();
  const configKey = (window.DRIVEFRAME_CONFIG?.googleApiKey || '').trim();
  if (activeKey && activeKey !== configKey) {
    u.searchParams.set('ak', activeKey);
  }

  if (includeTimestamp && state.currentTime > 0.1) {
    u.searchParams.set('t', state.currentTime.toFixed(2));
  }

  // Always embed compressed comment snapshot when no live relay is configured (or when requested),
  // so recipients see 100% of existing comments & vector drawings instantly with ZERO login!
  const shouldEmbedSnap = forceSnapshot || !relayUrl;
  if (shouldEmbedSnap && buildPayloadHandler) {
    const snap = await encodeReviewSnapshot(buildPayloadHandler());
    if (snap) {
      u.hash = `snap=${snap}`;
    }
  }

  return u.toString();
}

/* ==========================================================================
   SHARE REVIEW MODAL UI CONTROLLER
   ========================================================================== */

async function loadAppsScriptSource() {
  if (cachedScriptSource) return cachedScriptSource;
  try {
    const res = await fetch('./google-apps-script/DriveFrameShareRelay.gs', { cache: 'no-cache' });
    if (res.ok) {
      cachedScriptSource = await res.text();
      return cachedScriptSource;
    }
  } catch {}
  return '';
}

async function ensureCompanionsPublicRead() {
  for (const c of state.companionRenditions || []) {
    if (c?.id && c.id !== state.asset?.id) {
      await ensurePublicReadPermission(c.id).catch(() => {});
    }
  }
}

export async function openShareModal() {
  const modal = document.getElementById('shareModal');
  if (!modal || !state.asset) return;

  modal.classList.remove('hidden');

  const isDriveOwner = !state.guestMode && state.asset.source === 'drive' && isSignedIn();
  const isGuest = Boolean(state.guestMode);

  document.getElementById('shareOwnerControls')?.classList.toggle('hidden', !isDriveOwner);
  document.getElementById('shareRelaySection')?.classList.toggle('hidden', isGuest || state.asset.source === 'demo');
  document.getElementById('shareApiKeySection')?.classList.toggle('hidden', isGuest || state.asset.source === 'demo' || state.asset.source === 'local');
  document.getElementById('shareDemoNotice')?.classList.toggle('hidden', state.asset.source !== 'demo' && state.asset.source !== 'local');

  const includeTimeChk = document.getElementById('shareIncludeTimeChk');
  const tcLabel = document.getElementById('shareCurrentTcLabel');
  if (tcLabel) tcLabel.textContent = formatTimecode(state.currentTime, state.fps, 'smpte', true);
  if (includeTimeChk) includeTimeChk.checked = false;

  const relayInp = document.getElementById('shareRelayUrlInput');
  if (relayInp) relayInp.value = state.shareRelayUrl || '';

  const keyInp = document.getElementById('shareApiKeyInput');
  if (keyInp) keyInp.value = state.apiKey || '';
  const refEl = document.getElementById('shareApiKeyReferrer');
  if (refEl) {
    refEl.textContent =
      location.protocol === 'https:' ? `${location.origin}/*` : 'https://badcontent450-hub.github.io/*';
  }

  const allowChk = document.getElementById('shareAllowCommentsChk');
  const pubChk = document.getElementById('sharePublicVideoChk');

  if (isDriveOwner) {
    // Automatically prepare & enable unique share link on open so 1-click Share works effortlessly!
    if (!state.shareConfig.token) {
      state.shareConfig.token = generateShareToken();
    }
    state.shareConfig.enabled = true;
    if (allowChk) allowChk.checked = state.shareConfig.allowPublicComments !== false;

    setShareStatusLine('Saving latest comments to Google Drive…', 'saving');

    try {
      await saveReviewHandler?.(false);
      const [videoIsPub] = await Promise.all([
        getFilePublicStatus(state.asset.id),
      ]);
      if (pubChk) pubChk.checked = videoIsPub;

      // Ensure video + linked 1080p companions + review JSON are readable by anyone
      if (!videoIsPub) {
        setShareStatusLine('Setting Google Drive link sharing (Anyone with link can view)…', 'saving');
        try {
          await ensurePublicReadPermission(state.asset.id);
          if (pubChk) pubChk.checked = true;
        } catch (permErr) {
          console.warn('Could not auto-share video file:', permErr);
          showToast('Note: set video sharing to "Anyone with the link" in Google Drive if needed.', 'warn', 4200);
        }
      }
      if (state.driveReviewFileId) {
        await ensurePublicReadPermission(state.driveReviewFileId).catch(() => {});
      }
      await ensureCompanionsPublicRead();
      startLiveSync();
    } catch (err) {
      setShareStatusLine(`Could not sync to Drive: ${err.message}`, 'error');
    }
  }

  await refreshGeneratedShareLink();
  updateRelayStatusBadge();
  updateApiKeyStatusBadge();
}

export function closeShareModal() {
  document.getElementById('shareModal')?.classList.add('hidden');
}

function setShareStatusLine(text, kind = 'info') {
  const el = document.getElementById('shareModeBanner');
  if (!el) return;
  el.className = `notice-box${kind === 'live' ? ' emerald' : kind === 'warn' || kind === 'snapshot' ? ' amber' : ''}`;
  el.innerHTML = text;
}

function updateRelayStatusBadge() {
  const badge = document.getElementById('shareRelayBadge');
  const setupBox = document.getElementById('shareRelayDetails');
  const hasRelay = Boolean(getActiveRelayUrl());
  if (badge) {
    badge.textContent = hasRelay ? 'Connected' : 'Optional · 60s setup';
    badge.className = `spec-pill ${hasRelay ? 'synced' : 'uhd'}`;
  }
  if (setupBox && !hasRelay && !state.guestMode && state.asset?.source === 'drive') {
    setupBox.open = true;
  }
}

function updateApiKeyStatusBadge() {
  const badge = document.getElementById('shareApiKeyBadge');
  if (!badge) return;
  const hasKey = Boolean(getActiveApiKey());
  badge.textContent = hasKey ? 'Direct 4K Active' : 'Optional';
  badge.className = `spec-pill ${hasKey ? 'synced' : ''}`.trim();
}

async function refreshGeneratedShareLink() {
  const input = document.getElementById('shareGeneratedUrl');
  const countEl = document.getElementById('shareSummaryCounts');
  if (!input) return;

  const includeTimestamp = Boolean(document.getElementById('shareIncludeTimeChk')?.checked);
  const url = await buildShareUrl({ includeTimestamp });
  input.value = url;

  const total = state.comments.length;
  const drawings = state.comments.filter((c) => c.annotations?.length).length;
  if (countEl) {
    const compNote = state.companionRenditions?.length
      ? ` · +${state.companionRenditions.length} rendition${state.companionRenditions.length === 1 ? '' : 's'}`
      : '';
    countEl.textContent = `${total} comment${total === 1 ? '' : 's'} · ${drawings} frame drawing${drawings === 1 ? '' : 's'}${compNote}`;
  }

  const hasRelay = Boolean(getActiveRelayUrl());
  if (state.asset?.source === 'local') {
    setShareStatusLine(
      '<strong>Local disk video:</strong> Upload or open this file from Google Drive to generate a shareable public link.',
      'warn'
    );
  } else if (state.asset?.source === 'demo') {
    setShareStatusLine(
      '<strong>Demo reel link:</strong> Anyone can open this demo studio URL immediately.',
      'info'
    );
  } else if (!state.guestMode && !state.shareConfig?.enabled) {
    setShareStatusLine(
      '<strong>Public link disabled:</strong> Existing shared links are blocked until you re-enable sharing below.',
      'warn'
    );
  } else if (hasRelay) {
    const commentNote =
      state.shareConfig?.allowPublicComments !== false
        ? 'can view the video, all comments & drawings, <strong>and post live comments without signing in</strong> (auto-syncs live).'
        : 'can view the video, all comments & drawings in <strong>read-only mode</strong> (no sign-in required).';
    setShareStatusLine(`<strong>Live Public Link Ready:</strong> Anyone with this URL ${commentNote}`, 'live');
  } else {
    setShareStatusLine(
      `<strong>Snapshot Link Ready (all ${total} comment${total === 1 ? '' : 's'} &amp; drawings embedded):</strong> Anyone can watch &amp; view every comment immediately with <strong>no login</strong>. For <strong>live no-login public commenting</strong> directly into your Drive, paste your free Google Apps Script Relay URL below (60s, zero external APIs).`,
      'snapshot'
    );
  }
}

export function initShareModal() {
  const modal = document.getElementById('shareModal');
  document.getElementById('closeShareModalBtn')?.addEventListener('click', closeShareModal);
  document.getElementById('shareModalDoneBtn')?.addEventListener('click', closeShareModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeShareModal();
  });

  document.getElementById('copyShareUrlBtn')?.addEventListener('click', async () => {
    const val = document.getElementById('shareGeneratedUrl')?.value || '';
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      const btn = document.getElementById('copyShareUrlBtn');
      const orig = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(() => (btn.textContent = orig), 1600);
      showToast('Public review link copied (includes all comments & drawings)!', 'success');
    } catch {
      const inp = document.getElementById('shareGeneratedUrl');
      inp?.select();
      document.execCommand?.('copy');
      showToast('Copied review link.', 'success');
    }
  });

  document.getElementById('openSharePreviewBtn')?.addEventListener('click', () => {
    const val = document.getElementById('shareGeneratedUrl')?.value || '';
    if (val) window.open(val, '_blank', 'noopener');
  });

  document.getElementById('shareIncludeTimeChk')?.addEventListener('change', () => {
    refreshGeneratedShareLink();
  });

  document.getElementById('sharePublicVideoChk')?.addEventListener('change', async (e) => {
    if (!state.asset || !isSignedIn()) return;
    const checked = Boolean(e.target.checked);
    try {
      if (checked) {
        await ensurePublicReadPermission(state.asset.id);
        if (state.driveReviewFileId) await ensurePublicReadPermission(state.driveReviewFileId).catch(() => {});
        await ensureCompanionsPublicRead();
        state.shareConfig.enabled = true;
        await saveReviewHandler?.(false);
        startLiveSync();
        showToast('Video & review set to "Anyone with the link can view".', 'success');
      } else {
        state.shareConfig.enabled = false;
        await saveReviewHandler?.(false);
        stopLiveSync();
        showToast('DriveFrame public link disabled (Drive video file permissions unchanged).', 'info');
      }
      await refreshGeneratedShareLink();
    } catch (err) {
      showToast(`Permission update failed: ${err.message}`, 'error');
      e.target.checked = !checked;
    }
  });

  document.getElementById('shareAllowCommentsChk')?.addEventListener('change', async (e) => {
    state.shareConfig.allowPublicComments = Boolean(e.target.checked);
    await saveReviewHandler?.(false);
    await refreshGeneratedShareLink();
    showToast(
      state.shareConfig.allowPublicComments
        ? 'Public commenting enabled on this link.'
        : 'Link switched to view-only comments.',
      'info'
    );
  });

  document.getElementById('shareRegenTokenBtn')?.addEventListener('click', async () => {
    if (!state.asset || !isSignedIn()) return;
    state.shareConfig.token = generateShareToken();
    state.shareConfig.enabled = true;
    await saveReviewHandler?.(false);
    await refreshGeneratedShareLink();
    showToast('Generated new unique link — previous link revoked.', 'success');
  });

  // Copy Apps Script source code in 1 click
  document.getElementById('copyAppsScriptBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('copyAppsScriptBtn');
    const code = await loadAppsScriptSource();
    if (!code) {
      window.open('./google-apps-script/DriveFrameShareRelay.gs', '_blank', 'noopener');
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      const orig = btn.textContent;
      btn.textContent = 'Script Copied ✓';
      setTimeout(() => (btn.textContent = orig), 1800);
      showToast('Copied DriveFrameShareRelay.gs — paste into script.google.com!', 'success');
    } catch {
      window.open('./google-apps-script/DriveFrameShareRelay.gs', '_blank', 'noopener');
    }
  });

  // Save & live-verify Apps Script /exec URL
  document.getElementById('saveRelayUrlBtn')?.addEventListener('click', async () => {
    const inp = document.getElementById('shareRelayUrlInput');
    const btn = document.getElementById('saveRelayUrlBtn');
    const check = normalizeRelayUrl(inp?.value || '');
    if (!check.ok) {
      showToast(check.error, 'warn', 5000);
      return;
    }
    if (!check.url) {
      saveRelayUrl('');
      updateRelayStatusBadge();
      await refreshGeneratedShareLink();
      showToast('Cleared live relay URL (reverted to snapshot links).', 'info');
      return;
    }

    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Testing…';
    try {
      await pingShareRelay(check.url);
      saveRelayUrl(check.url);
      if (inp) inp.value = check.url;
      updateRelayStatusBadge();
      await refreshGeneratedShareLink();
      startLiveSync();
      emit('relay:updated', check.url);
      showToast('Google Apps Script Live Relay connected! Public links now sync comments in real time.', 'success', 4200);
    } catch (err) {
      showToast(
        `Could not reach relay (${err.message}). Check "Who has access: Anyone" and copy the /exec URL.`,
        'error',
        5800
      );
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Save optional read-only domain-restricted Google Drive Browser API Key
  document.getElementById('saveApiKeyBtn')?.addEventListener('click', async () => {
    const inp = document.getElementById('shareApiKeyInput');
    const raw = String(inp?.value || '').trim();
    if (!raw) {
      saveApiKey('');
      await syncTokenToServiceWorker();
      updateApiKeyStatusBadge();
      await refreshGeneratedShareLink();
      showToast('Cleared optional API key (guests will use Google Drive preview embed).', 'info');
      return;
    }
    if (!isValidGoogleApiKey(raw)) {
      showToast('Expected a Google Cloud Browser API key starting with AIza…', 'warn', 4200);
      return;
    }
    saveApiKey(raw);
    if (inp) inp.value = raw;
    await syncTokenToServiceWorker();
    updateApiKeyStatusBadge();
    await refreshGeneratedShareLink();
    showToast('Saved restricted API key! New share links stream directly via Turbo <video> for guests.', 'success', 4200);
  });

  // Pause live polling while hidden or offline; resume immediately on return (with short cooldown)
  document.addEventListener('visibilitychange', () => {
    if (!state.liveSyncActive) return;
    if (document.visibilityState === 'visible') {
      pollStepIdx = 0;
      if (Date.now() - lastPollAt >= VISIBILITY_POLL_COOLDOWN_MS) {
        pollOnce().finally(() => scheduleNextPoll());
      } else {
        scheduleNextPoll();
      }
    } else if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  });

  window.addEventListener('online', () => {
    if (!state.liveSyncActive || document.visibilityState !== 'visible') return;
    pollStepIdx = 0;
    pollOnce().finally(() => scheduleNextPoll());
  });

  window.addEventListener('offline', () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  });
}
