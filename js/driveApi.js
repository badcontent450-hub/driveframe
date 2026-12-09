/**
 * Google Drive API v3 + Google Identity Services (GIS) OAuth + Cloud Review Sync
 * Also auto-detects optional local bridge (`server.mjs --gdrive-cli`) when running locally.
 */

import { state, emit, showToast, STORAGE_KEYS } from './state.js';
import { formatTimecode } from './timecode.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const REVIEW_FOLDER_NAME = (window.DRIVEFRAME_CONFIG && window.DRIVEFRAME_CONFIG.reviewFolderName) || 'DriveFrame_Reviews';

const FILE_FIELDS =
  'id,name,mimeType,size,modifiedTime,createdTime,thumbnailLink,iconLink,webViewLink,starred,driveId,parents,resourceKey,videoMediaMetadata(width,height,durationMillis),capabilities(canComment,canEdit)';

let tokenClient = null;
let cachedTokenClientKey = '';
let cachedReviewFolderId = null;
let refreshPromise = null;

function buildScopes() {
  const scopes = [
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
  ];
  if (state.includeInstallScope) {
    // Registers the app in Google Drive's native "Open with" menu once Drive UI integration is enabled
    scopes.push('https://www.googleapis.com/auth/drive.install');
  }
  return scopes.join(' ');
}

function waitForGsi(timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.oauth2) return resolve(window.google.accounts.oauth2);
    const start = Date.now();
    const timer = setInterval(() => {
      if (window.google?.accounts?.oauth2) {
        clearInterval(timer);
        resolve(window.google.accounts.oauth2);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Google Identity Services script failed to load. Check internet connection or ad-blocker.'));
      }
    }, 100);
  });
}

export function isSignedIn() {
  return Boolean(state.accessToken && Date.now() < state.tokenExpiresAt - 10000);
}

/**
 * Request an OAuth 2.0 access token via Google Identity Services popup (or silent refresh).
 */
export async function signInGoogle({ silent = false, prompt = '' } = {}) {
  if (!state.clientId) {
    throw new Error('NO_CLIENT_ID');
  }
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const oauth2 = await waitForGsi();
    const scopeStr = buildScopes();
    const clientKey = `${state.clientId}::${scopeStr}`;

    return new Promise((resolve, reject) => {
      const handleResponse = async (resp) => {
        if (resp.error) {
          reject(new Error(resp.error_description || resp.error));
          return;
        }
        state.accessToken = resp.access_token;
        const expiresInSec = Number(resp.expires_in) || 3599;
        state.tokenExpiresAt = Date.now() + expiresInSec * 1000;
        cachedReviewFolderId = null;

        try {
          sessionStorage.setItem(
            'driveframe_session_tok',
            JSON.stringify({ token: state.accessToken, expiresAt: state.tokenExpiresAt })
          );
        } catch {}

        if (!state.user) {
          await fetchUserProfile().catch(() => {});
        }
        emit('auth:changed', { signedIn: true, user: state.user });
        resolve(state.accessToken);
      };

      const handleError = (err) => {
        reject(new Error(err?.message || err?.type || 'Sign-in cancelled'));
      };

      if (!tokenClient || cachedTokenClientKey !== clientKey) {
        cachedTokenClientKey = clientKey;
        tokenClient = oauth2.initTokenClient({
          client_id: state.clientId,
          scope: scopeStr,
          callback: handleResponse,
          error_callback: handleError,
        });
      } else {
        tokenClient.callback = handleResponse;
        tokenClient.error_callback = handleError;
      }

      tokenClient.requestAccessToken({
        prompt: silent ? 'none' : prompt || (state.user ? '' : 'consent'),
        hint: state.user?.email || undefined,
      });
    });
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function restoreSessionToken() {
  try {
    const raw = sessionStorage.getItem('driveframe_session_tok');
    if (!raw) return false;
    const { token, expiresAt } = JSON.parse(raw);
    if (!token || !expiresAt || Date.now() > expiresAt - 30000) {
      sessionStorage.removeItem('driveframe_session_tok');
      return false;
    }
    state.accessToken = token;
    state.tokenExpiresAt = expiresAt;
    await fetchUserProfile();
    emit('auth:changed', { signedIn: true, user: state.user });
    return true;
  } catch {
    state.accessToken = null;
    state.tokenExpiresAt = 0;
    return false;
  }
}

export async function ensureFreshToken(forceRefresh = false) {
  if (!forceRefresh && isSignedIn()) return state.accessToken;
  if (!state.clientId) return null;
  try {
    return await signInGoogle({ silent: true });
  } catch {
    return isSignedIn() ? state.accessToken : null;
  }
}

export function signOutGoogle() {
  const tok = state.accessToken;
  state.accessToken = null;
  state.tokenExpiresAt = 0;
  state.user = null;
  cachedReviewFolderId = null;
  try {
    sessionStorage.removeItem('driveframe_session_tok');
  } catch {}
  if (tok && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(tok, () => {});
    } catch {}
  }
  emit('auth:changed', { signedIn: false, user: null });
}

async function driveFetch(url, options = {}, retryOn401 = true) {
  const token = await ensureFreshToken(false);
  if (!token) throw new Error('AUTH_REQUIRED');

  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);

  const rkPairs = Object.entries(state.resourceKeys || {})
    .filter(([, v]) => Boolean(v))
    .slice(0, 20)
    .map(([k, v]) => `${k}/${v}`);
  if (rkPairs.length > 0 && !headers.has('X-Goog-Drive-Resource-Keys')) {
    headers.set('X-Goog-Drive-Resource-Keys', rkPairs.join(','));
  }

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && retryOn401) {
    const fresh = await ensureFreshToken(true);
    if (fresh) {
      return driveFetch(url, options, false);
    }
    signOutGoogle();
    throw new Error('AUTH_EXPIRED');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = body?.error?.message || `Google Drive API error (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res;
}

export async function fetchUserProfile() {
  const res = await driveFetch('https://www.googleapis.com/oauth2/v3/userinfo');
  const data = await res.json();
  state.user = {
    name: data.name || data.email || 'Google User',
    email: data.email || '',
    picture: data.picture || '',
  };
  if (!localStorage.getItem(STORAGE_KEYS.reviewerName) && state.user.name) {
    state.reviewerName = state.user.name;
    const inp = document.getElementById('reviewerNameInput');
    if (inp) inp.value = state.reviewerName;
  }
  return state.user;
}

/**
 * Normalize a Google Drive v3 File resource into a DriveFrame asset object
 */
export function normalizeDriveFile(f, source = 'drive') {
  const vm = f.videoMediaMetadata || {};
  return {
    id: f.id,
    name: f.name || 'Untitled Video',
    source,
    mimeType: f.mimeType || 'video/mp4',
    size: Number(f.size) || 0,
    modifiedTime: f.modifiedTime || f.createdTime || '',
    thumbnailLink: f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, '=s480') : '',
    webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
    starred: Boolean(f.starred),
    driveId: f.driveId || null,
    parents: f.parents || [],
    resourceKey: f.resourceKey || state.resourceKeys[f.id] || null,
    width: Number(vm.width) || 0,
    height: Number(vm.height) || 0,
    durationMs: Number(vm.durationMillis) || 0,
    canComment: f.capabilities?.canComment !== false,
    canEdit: f.capabilities?.canEdit !== false,
  };
}

export async function getDriveFileMetadata(fileId, resourceKey = null) {
  if (resourceKey) {
    state.resourceKeys[fileId] = resourceKey;
  }
  if (state.localBridgeAvailable && !isSignedIn()) {
    const r = await fetch(`./api/drive/file/${encodeURIComponent(fileId)}`);
    if (!r.ok) throw new Error(`Could not load file metadata (${r.status})`);
    const f = await r.json();
    return normalizeDriveFile(f, 'bridge');
  }
  const params = new URLSearchParams({
    fields: FILE_FIELDS,
    supportsAllDrives: 'true',
  });
  const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params}`);
  const f = await res.json();
  return normalizeDriveFile(f, 'drive');
}

const QUALITY_TOKEN_RE =
  /^(?:proxy|stream|web|preview|lite|compressed|review|h264|h265|hevc|prores|dnxhr|master|orig|original|raw|uhd|fhd|fullhd|hd|sd|4k|8k|2k|2160p|1440p|1080p|720p|540p|480p|360p|2160|1440|1080|720|540|480|360)+$/i;

/**
 * Strip extension & resolution/delivery/master tokens so sibling renditions
 * (e.g. `AcidRain_FINAL_MASTER_4K.mp4` <-> `AcidRain_FINAL_MASTER_1080p.mp4`)
 * share one canonical stem without falsely colliding with `Part_04` vs `Part_05`.
 */
export function normalizeVideoStem(filename) {
  const base = String(filename || '')
    .trim()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .toLowerCase()
    .replace(/[\s.\-()[\]]+/g, '_');

  const tokens = base
    .split('_')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !QUALITY_TOKEN_RE.test(t));

  return tokens.join('_');
}

export function getRenditionLabel(file) {
  const h = Number(file?.height) || 0;
  const name = String(file?.name || '');
  if (h >= 2160 || /(?:^|[^a-z0-9])(4k|uhd)(?:[^a-z0-9]|$)|(?<!\d)2160p/i.test(name)) return '4K UHD';
  if (h >= 1440 || /(?<!\d)1440p/i.test(name)) return '1440p QHD';
  if (h >= 1080 || /(?<!\d)1080p|(?:^|[^a-z0-9])fhd(?:[^a-z0-9]|$)/i.test(name)) return '1080p Smooth';
  if (h >= 720 || /(?<!\d)720p/i.test(name)) return '720p Fast';
  if (h > 0) return `${h}p Proxy`;
  if (/proxy/i.test(name)) return 'Proxy';
  return 'Alt Version';
}

/**
 * Find sibling companion renditions (e.g. 1080p / 720p / Proxy) stored inside
 * the same Google Drive folder as `asset` so editors can toggle quality smoothly
 * while keeping all timestamped comments & drawings attached to the primary file.
 */
export async function findCompanionRenditions(asset) {
  if (!asset || asset.source !== 'drive' || !isSignedIn()) return [];
  const parentId = Array.isArray(asset.parents) && asset.parents[0] ? asset.parents[0] : null;
  if (!parentId) return [];

  const targetStem = normalizeVideoStem(asset.name);
  if (!targetStem || targetStem.length < 3) return [];

  try {
    const videoClause = `(mimeType contains 'video/' or fileExtension = 'mp4' or fileExtension = 'mov' or fileExtension = 'webm' or fileExtension = 'm4v')`;
    const q = `'${escapeQueryStr(parentId)}' in parents and trashed = false and ${videoClause}`;
    const params = new URLSearchParams({
      q,
      fields: `files(id,name,mimeType,size,resourceKey,videoMediaMetadata(width,height,durationMillis))`,
      pageSize: '80',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (asset.driveId) {
      params.set('corpora', 'drive');
      params.set('driveId', asset.driveId);
    }

    const res = await driveFetch(`${DRIVE_API}/files?${params}`);
    const data = await res.json();
    const siblings = data.files || [];
    const primaryDur = Number(asset.durationMs) || 0;

    const matches = [];
    for (const f of siblings) {
      if (!f.id || f.id === asset.id) continue;
      if (normalizeVideoStem(f.name) !== targetStem) continue;
      const vm = f.videoMediaMetadata || {};
      const dur = Number(vm.durationMillis) || 0;
      if (primaryDur > 0 && dur > 0) {
        const tolerance = Math.max(3500, primaryDur * 0.03);
        if (Math.abs(primaryDur - dur) > tolerance) continue;
      }
      const norm = {
        id: f.id,
        name: f.name || 'Companion Video',
        mimeType: f.mimeType || 'video/mp4',
        size: Number(f.size) || 0,
        width: Number(vm.width) || 0,
        height: Number(vm.height) || 0,
        durationMs: dur,
        resourceKey: f.resourceKey || null,
      };
      norm.label = getRenditionLabel(norm);
      if (norm.resourceKey) state.resourceKeys[norm.id] = norm.resourceKey;
      matches.push(norm);
    }

    // Sort highest resolution first (e.g. 1080p Smooth above 720p Fast), smaller size tie-breaker
    matches.sort((a, b) => {
      if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
      return (a.size || 0) - (b.size || 0);
    });
    return matches.slice(0, 6);
  } catch (err) {
    console.warn('Could not probe sibling companion renditions:', err);
    return [];
  }
}

export async function listSharedDrives() {
  if (state.localBridgeAvailable && !isSignedIn()) {
    const r = await fetch('./api/drive/drives');
    if (!r.ok) return [];
    const data = await r.json();
    return data.drives || [];
  }
  const params = new URLSearchParams({ pageSize: '50', fields: 'drives(id,name)' });
  const res = await driveFetch(`${DRIVE_API}/drives?${params}`);
  const data = await res.json();
  return data.drives || [];
}

function escapeQueryStr(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * List Drive videos (and folders when browsing My Drive or a Shared Drive)
 */
export async function listDriveItems({
  source = 'all',
  folderId = 'root',
  search = '',
  sort = 'modified',
  pageToken = null,
} = {}) {
  // Optional local bridge fallback (when user runs `node server.mjs --gdrive-cli`)
  if (state.localBridgeAvailable && !isSignedIn()) {
    const qs = new URLSearchParams({ source, folderId, search, sort });
    const r = await fetch(`./api/drive/list?${qs}`);
    if (!r.ok) throw new Error(`Local Drive bridge error (${r.status})`);
    const data = await r.json();
    return {
      folders: data.folders || [],
      videos: (data.videos || []).map((f) => normalizeDriveFile(f, 'bridge')),
      nextPageToken: null,
    };
  }

  const orderBy =
    sort === 'name'
      ? 'folder,name_natural'
      : sort === 'size'
      ? 'folder,quotaBytesUsed desc'
      : 'folder,modifiedTime desc';

  const isFolderMode = source === 'mydrive' || source.startsWith('drive:');
  const videoClause = `(mimeType contains 'video/' or fileExtension = 'mp4' or fileExtension = 'mov' or fileExtension = 'webm' or fileExtension = 'mkv' or fileExtension = 'm4v')`;
  const clauses = ['trashed = false'];

  if (search.trim()) {
    clauses.push(`name contains '${escapeQueryStr(search.trim())}'`);
    clauses.push(videoClause);
  } else if (isFolderMode) {
    clauses.push(`'${escapeQueryStr(folderId)}' in parents`);
    clauses.push(`(mimeType = 'application/vnd.google-apps.folder' or ${videoClause})`);
  } else if (source === 'shared') {
    clauses.push('sharedWithMe = true');
    clauses.push(videoClause);
  } else if (source === 'starred') {
    clauses.push('starred = true');
    clauses.push(videoClause);
  } else {
    clauses.push(videoClause);
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: `nextPageToken,files(${FILE_FIELDS})`,
    pageSize: '24',
    orderBy: search.trim() ? 'modifiedTime desc' : orderBy,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

  if (source.startsWith('drive:')) {
    params.set('corpora', 'drive');
    params.set('driveId', source.slice('drive:'.length));
  } else if (source === 'all' || source === 'recent' || search.trim()) {
    params.set('corpora', 'allDrives');
  }

  if (pageToken) params.set('pageToken', pageToken);

  const res = await driveFetch(`${DRIVE_API}/files?${params}`);
  const data = await res.json();
  const files = data.files || [];

  const folders = files
    .filter((f) => f.mimeType === 'application/vnd.google-apps.folder')
    .map((f) => ({ id: f.id, name: f.name, driveId: f.driveId || null }));

  const videos = files
    .filter((f) => f.mimeType !== 'application/vnd.google-apps.folder')
    .map((f) => normalizeDriveFile(f, 'drive'));

  return { folders, videos, nextPageToken: data.nextPageToken || null };
}

/* ==========================================================================
   ZERO-DATABASE CLOUD REVIEW SYNC (DriveFrame_Reviews/review_<fileId>.json)
   ========================================================================== */

async function ensureReviewFolder() {
  if (cachedReviewFolderId) return cachedReviewFolderId;
  const q = `name = '${escapeQueryStr(REVIEW_FOLDER_NAME)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const params = new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' });
  const res = await driveFetch(`${DRIVE_API}/files?${params}`);
  const data = await res.json();
  if (data.files && data.files.length > 0) {
    cachedReviewFolderId = data.files[0].id;
    return cachedReviewFolderId;
  }

  const createRes = await driveFetch(`${DRIVE_API}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: REVIEW_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'DriveFrame video review annotations and timestamped comments (JSON sidecars).',
    }),
  });
  const created = await createRes.json();
  cachedReviewFolderId = created.id;
  return cachedReviewFolderId;
}

export async function loadReviewFromDrive(videoFileId, preferredReviewFileId = null) {
  if (!isSignedIn()) return null;
  try {
    if (preferredReviewFileId) {
      try {
        const dl = await driveFetch(
          `${DRIVE_API}/files/${encodeURIComponent(preferredReviewFileId)}?alt=media&supportsAllDrives=true`
        );
        const review = await dl.json();
        return { driveFileId: preferredReviewFileId, review };
      } catch {
        // Fall back to search by filename
      }
    }

    const fileName = `review_${videoFileId}.json`;
    const q = `name = '${escapeQueryStr(fileName)}' and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,modifiedTime)',
      pageSize: '3',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const res = await driveFetch(`${DRIVE_API}/files?${params}`);
    const data = await res.json();
    const match = data.files?.[0];
    if (!match) return { driveFileId: null, review: null };

    const dl = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(match.id)}?alt=media&supportsAllDrives=true`);
    const review = await dl.json();
    return { driveFileId: match.id, review, modifiedTime: match.modifiedTime || null };
  } catch (err) {
    console.warn('Could not load sidecar review from Drive:', err);
    return null;
  }
}

export async function getDriveFileModifiedTime(fileId) {
  if (!isSignedIn() || !fileId) return null;
  try {
    const res = await driveFetch(
      `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=modifiedTime&supportsAllDrives=true`
    );
    const data = await res.json();
    return data.modifiedTime || null;
  } catch {
    return null;
  }
}

export async function getFilePublicStatus(fileId) {
  if (!isSignedIn() || !fileId) return false;
  try {
    const res = await driveFetch(
      `${DRIVE_API}/files/${encodeURIComponent(fileId)}/permissions?fields=permissions(id,type,role)&supportsAllDrives=true`
    );
    const data = await res.json();
    return (data.permissions || []).some((p) => p.type === 'anyone');
  } catch {
    return false;
  }
}

export async function ensurePublicReadPermission(fileId) {
  if (!isSignedIn() || !fileId) return false;
  const already = await getFilePublicStatus(fileId);
  if (already) return true;
  await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' }),
  });
  return true;
}

export async function revokePublicReadPermission(fileId) {
  if (!isSignedIn() || !fileId) return;
  try {
    const res = await driveFetch(
      `${DRIVE_API}/files/${encodeURIComponent(fileId)}/permissions?fields=permissions(id,type)&supportsAllDrives=true`
    );
    const data = await res.json();
    const pub = (data.permissions || []).find((p) => p.type === 'anyone');
    if (pub?.id) {
      await driveFetch(
        `${DRIVE_API}/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(pub.id)}?supportsAllDrives=true`,
        { method: 'DELETE' }
      );
    }
  } catch (err) {
    console.warn('Could not revoke public permission:', err);
  }
}

export async function saveReviewToDrive(videoFileId, reviewPayload, existingDriveFileId = null) {
  if (!isSignedIn()) return null;
  const jsonStr = JSON.stringify(reviewPayload, null, 2);

  if (existingDriveFileId) {
    const res = await driveFetch(
      `${UPLOAD_API}/files/${encodeURIComponent(existingDriveFileId)}?uploadType=media&fields=id,modifiedTime`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: jsonStr,
      }
    );
    const updated = await res.json();
    return updated.id;
  }

  const folderId = await ensureReviewFolder();
  const metadata = {
    name: `review_${videoFileId}.json`,
    mimeType: 'application/json',
    parents: [folderId],
    description: `DriveFrame annotations for ${reviewPayload.fileName || videoFileId}`,
  };

  const boundary = 'driveframe_mp_' + Math.random().toString(36).slice(2);
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonStr}\r\n` +
    `--${boundary}--`;

  const res = await driveFetch(`${UPLOAD_API}/files?uploadType=multipart&fields=id,modifiedTime`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  const created = await res.json();
  return created.id;
}

/**
 * Safely move a DriveFrame review sidecar JSON (`DriveFrame_Reviews/review_<id>.json`)
 * to/from Google Drive Trash without ever touching the original video file.
 */
export async function setDriveFileTrashed(fileId, trashed = true) {
  if (!isSignedIn() || !fileId) return false;
  try {
    await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,trashed`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ trashed: Boolean(trashed) }),
    });
    return true;
  } catch (err) {
    console.warn('Could not update Drive trash status:', err);
    return false;
  }
}

/**
 * Resumable chunked Google Drive API v3 upload for a dropped new video version (V2, V3, ...).
 * Uploads into `parentFolderId` (same folder as V1) when provided, reporting live progress.
 */
export async function uploadVideoVersionToDrive(file, { parentFolderId = null, onProgress = null, signal = null } = {}) {
  if (!isSignedIn()) throw new Error('Sign in with Google Drive first to upload a new version.');
  if (!file) throw new Error('No video file selected.');

  const mimeType = file.type || 'video/mp4';
  const totalSize = file.size;
  const metadata = { name: file.name, mimeType };
  if (parentFolderId) metadata.parents = [parentFolderId];

  const initParams = new URLSearchParams({
    uploadType: 'resumable',
    supportsAllDrives: 'true',
    fields: FILE_FIELDS,
  });

  const initRes = await driveFetch(`${UPLOAD_API}/files?${initParams}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(totalSize),
    },
    body: JSON.stringify(metadata),
    signal,
  });

  const uploadUrl = initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload session URL.');
  }

  // 8 MB chunks (strict multiple of 256 KB required by Google Drive resumable upload API)
  const CHUNK_SIZE = 8 * 1024 * 1024;
  let offset = 0;
  let createdFile = null;
  const startedAt = performance.now();

  if (totalSize === 0) {
    const res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType, 'Content-Length': '0' },
      signal,
    });
    if (!res.ok) throw new Error(`Upload failed (${res.status})`);
    createdFile = await res.json();
  } else {
    while (offset < totalSize) {
      const end = Math.min(offset + CHUNK_SIZE, totalSize);
      const slice = file.slice(offset, end);
      const contentRange = `bytes ${offset}-${end - 1}/${totalSize}`;

      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Range': contentRange,
        },
        body: slice,
        signal,
      });

      if (res.status === 308) {
        const rangeHdr = res.headers.get('Range');
        const m = rangeHdr && /bytes=0-(\d+)/.exec(rangeHdr);
        offset = m ? Number(m[1]) + 1 : end;
      } else if (res.ok) {
        createdFile = await res.json();
        offset = totalSize;
      } else {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error?.message || `Upload chunk failed (${res.status})`);
      }

      const elapsed = Math.max(0.1, (performance.now() - startedAt) / 1000);
      const speed = offset / elapsed;
      onProgress?.({
        loaded: offset,
        total: totalSize,
        pct: Math.min(100, (offset / totalSize) * 100),
        speed,
      });
    }
  }

  if (!createdFile?.id) throw new Error('Upload completed but returned no file metadata.');
  return normalizeDriveFile(createdFile, 'drive');
}

/**
 * Push open DriveFrame comments to native Google Drive file comments API
 */
export async function pushCommentsToNativeDrive(videoFileId, comments, fps) {
  if (!isSignedIn()) {
    throw new Error('Sign in with Google Drive first to push native Drive comments.');
  }
  const openToPush = comments.filter((c) => !c.pushedToDrive);
  if (openToPush.length === 0) {
    showToast('All comments are already pushed to Google Drive.', 'info');
    return 0;
  }
  let count = 0;
  for (const c of openToPush) {
    const tc = formatTimecode(c.time, fps, 'smpte', true);
    const rangeStr = c.endTime != null ? ` → ${formatTimecode(c.endTime, fps, 'smpte', true)}` : '';
    const annNote = c.annotations?.length ? ` [${c.annotations.length} drawing${c.annotations.length > 1 ? 's' : ''} in DriveFrame]` : '';
    const content = `[${tc}${rangeStr} · Frame ${c.frame}] (${(c.tag || 'note').toUpperCase()}) ${c.text}${annNote}`;
    await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(videoFileId)}/comments?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    c.pushedToDrive = true;
    count++;
  }
  return count;
}

/**
 * Probe optional local `server.mjs --gdrive-cli` helper (fails silently on GitHub Pages)
 */
export async function detectLocalBridge() {
  if (location.protocol === 'file:' || location.hostname.endsWith('github.io')) {
    state.localBridgeAvailable = false;
    return false;
  }
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    state.localBridgeAvailable = Boolean(data?.gdriveBridge);
    if (state.localBridgeAvailable) {
      state.user = data.user || { name: 'Local Drive Bridge', email: 'Connected via gdrive CLI' };
      emit('auth:changed', { signedIn: false, bridge: true, user: state.user });
    }
    return state.localBridgeAvailable;
  } catch {
    state.localBridgeAvailable = false;
    return false;
  }
}
