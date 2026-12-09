/**
 * Central Reactive Store & LocalStorage Persistence Helpers
 */

export const STORAGE_KEYS = {
  clientId: 'driveframe_google_client_id',
  apiKey: 'driveframe_google_api_key',
  shareRelayUrl: 'driveframe_share_relay_url',
  includeInstallScope: 'driveframe_include_install_scope',
  reviewerName: 'driveframe_reviewer_name',
  reviewPrefix: 'driveframe_review_v1_',
  reviewIndex: 'driveframe_review_index_v1',
  recentLocal: 'driveframe_recent_assets_v1',
  streamProfile: 'driveframe_stream_profile_v1',
};

export const TAG_META = {
  fix: { label: 'Fix Required', cls: 'tag-fix', pinColor: '#FF3B5C' },
  color: { label: 'Color / Grade', cls: 'tag-color', pinColor: '#FFB800' },
  audio: { label: 'Audio / SFX', cls: 'tag-audio', pinColor: '#00D4FF' },
  gfx: { label: 'Motion / GFX', cls: 'tag-gfx', pinColor: '#2F9BFF' },
  cut: { label: 'Cut / Pacing', cls: 'tag-cut', pinColor: '#FF6B2B' },
  approved: { label: 'Approved', cls: 'tag-approved', pinColor: '#22E58B' },
  note: { label: 'Note', cls: 'tag-note', pinColor: '#CBD5E1' },
};

export const state = {
  view: 'library', // 'library' | 'review'

  // Backend mode detected automatically ('spa' for GitHub Pages/static, 'local-bridge' if server.mjs --gdrive-cli)
  localBridgeAvailable: false,
  swReady: false,
  streamProfile: 'balanced', // 'eco' | 'balanced' | 'turbo'

  // Google Auth state
  clientId: '',
  apiKey: '',
  shareRelayUrl: '',
  includeInstallScope: true,
  accessToken: null,
  tokenExpiresAt: 0,
  user: null, // { name, email, picture }
  resourceKeys: {},

  // Library state
  librarySource: 'all', // 'all' | 'recent' | 'mydrive' | 'shared' | 'starred' | 'reviewed' | 'drive:<id>'
  folderStack: [{ id: 'root', name: 'My Drive' }],
  sharedDrives: [],
  folders: [],
  videos: [],
  nextPageToken: null,
  libraryLoading: false,
  libraryViewMode: 'grid', // 'grid' | 'list'
  librarySearch: '',
  libraryResFilter: 'all',
  librarySort: 'modified',
  reviewedTab: 'active', // 'active' | 'trash'

  // Active review asset
  asset: null,
  companionRenditions: [], // Sibling 1080p/720p/Proxy versions auto-linked in same Drive folder
  activeStreamFileId: null, // May point to a 1080p companion while comments stay tied to asset.id!
  // { id, name, source: 'drive'|'local'|'demo'|'bridge', size, mimeType, width, height, durationMs, fps, webViewLink, thumbnailLink, resourceKey, localFile, demoScene }
  playbackMode: 'direct', // 'direct' | 'public-direct' | 'blob' | 'proxy' | 'local' | 'demo' | 'companion:<id>'
  duration: 0,
  currentTime: 0,
  paused: true,
  fps: 24,
  tcMode: 'smpte', // 'smpte' | 'frames' | 'seconds'
  playbackRate: 1,
  loop: false,
  inPoint: null,
  outPoint: null,
  zoom: 'fit', // 'fit' | 1 | 2 | 4
  panX: 0,
  panY: 0,
  guides: 'none',
  sidebarOpen: true,

  // Active review data (synced to DriveFrame_Reviews/review_<id>.json + localStorage)
  reviewStatus: 'needs_review',
  comments: [],
  driveReviewFileId: null,
  reviewUpdatedAt: null,
  shareConfig: {
    enabled: false,
    token: '',
    allowPublicComments: true,
  },
  localDeletedIds: new Set(),
  syncState: 'idle', // 'idle' | 'saving' | 'synced' | 'live' | 'local' | 'snapshot' | 'error'
  lastSyncedAt: null,
  liveSyncActive: false,

  // Zero-login guest share session (when recipient opens a public Share link without Google login)
  guestMode: false,
  guestSession: null, // { fileId, reviewId, shareToken, relayUrl, apiKey, resourceKey, allowPublicComments, mode: 'relay'|'snapshot', hasLocalDrafts: false }

  // Comment sidebar UI state
  commentFilter: 'all',
  commentSort: 'timecode',
  commentSearch: '',
  activeCommentId: null,
  composerLockedTime: null,
  composerEndTime: null,
  reviewerName: 'Director',

  // Annotation engine state
  tool: 'cursor', // 'cursor'|'pencil'|'highlighter'|'arrow'|'line'|'ellipse'|'rect'|'spotlight'|'pin'|'text'|'eraser'
  color: '#FF3B5C',
  strokeWidth: 4,
  draftShapes: [],
  undoStack: [],
  redoStack: [],
  selectedShapeId: null,
  autoShowAnnotations: true,
  pinnedViewCommentId: null,
  pinCounter: 1,

  // Pending file opened via ?state= or ?fileId= prior to Google sign-in
  pendingDriveOpen: null,
};

// In-memory cache of local File objects dropped during this browser session (supports V1/V2 local switching)
export const localFileCache = new Map();

const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event)?.delete(fn);
}

export function emit(event, payload) {
  const set = listeners.get(event);
  if (!set) return;
  for (const fn of set) {
    try {
      fn(payload);
    } catch (err) {
      console.error(`[Event:${event}]`, err);
    }
  }
}

export function loadSavedClientId() {
  const cfg = (window.DRIVEFRAME_CONFIG && window.DRIVEFRAME_CONFIG.googleClientId) || '';
  const stored = localStorage.getItem(STORAGE_KEYS.clientId) || '';
  return (stored || cfg).trim();
}

export function saveClientId(id) {
  const clean = String(id || '').trim();
  state.clientId = clean;
  if (clean) localStorage.setItem(STORAGE_KEYS.clientId, clean);
  else localStorage.removeItem(STORAGE_KEYS.clientId);
}

export function loadSavedApiKey() {
  const cfg = (window.DRIVEFRAME_CONFIG && window.DRIVEFRAME_CONFIG.googleApiKey) || '';
  const stored = localStorage.getItem(STORAGE_KEYS.apiKey) || '';
  return (stored || cfg).trim();
}

export function saveApiKey(key) {
  const clean = String(key || '').trim();
  state.apiKey = clean;
  if (clean) localStorage.setItem(STORAGE_KEYS.apiKey, clean);
  else localStorage.removeItem(STORAGE_KEYS.apiKey);
}

export function loadSavedRelayUrl() {
  const cfg = (window.DRIVEFRAME_CONFIG && window.DRIVEFRAME_CONFIG.shareRelayUrl) || '';
  const stored = localStorage.getItem(STORAGE_KEYS.shareRelayUrl) || '';
  return (stored || cfg).trim();
}

export function saveRelayUrl(url) {
  const clean = String(url || '').trim();
  state.shareRelayUrl = clean;
  if (clean) localStorage.setItem(STORAGE_KEYS.shareRelayUrl, clean);
  else localStorage.removeItem(STORAGE_KEYS.shareRelayUrl);
}

export function loadLocalReview(assetId) {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.reviewPrefix + assetId);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function loadReviewIndex() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.reviewIndex) || '{}');
  } catch {
    return {};
  }
}

export function saveReviewIndex(idx) {
  try {
    localStorage.setItem(STORAGE_KEYS.reviewIndex, JSON.stringify(idx || {}));
  } catch (err) {
    console.warn('Could not save review index:', err);
  }
}

function toVersionDescriptor(item, versionNum = 1, note = '') {
  return {
    versionNum,
    id: item.id,
    name: item.name || 'Untitled Video',
    source: item.source || 'drive',
    size: Number(item.size) || 0,
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
    durationMs: Number(item.durationMs) || 0,
    mimeType: item.mimeType || 'video/mp4',
    thumbnailLink: item.thumbnailLink || '',
    webViewLink: item.webViewLink || '',
    resourceKey: item.resourceKey || null,
    parents: Array.isArray(item.parents) ? item.parents.slice(0, 3) : [],
    driveId: item.driveId || null,
    driveReviewFileId: item.driveReviewFileId || null,
    status: item.status || 'needs_review',
    commentCount: Number(item.commentCount) || 0,
    openCount: Number(item.openCount) || 0,
    isDemo: Boolean(item.isDemo),
    demoScene: item.demoScene || null,
    addedAt: item.addedAt || item.updatedAt || new Date().toISOString(),
    note: note || item.note || '',
  };
}

/**
 * Return the ordered version list [V1, V2, ...] for any reviewed index entry.
 */
export function getEntryVersions(entry) {
  if (!entry) return [];
  if (Array.isArray(entry.versions) && entry.versions.length > 0) {
    return entry.versions.map((v, i) => ({ ...v, versionNum: i + 1 }));
  }
  return [toVersionDescriptor(entry, 1)];
}

/**
 * Find the reviewIndex key holding `assetId` (either directly or inside its version stack).
 */
export function findStackKeyForAsset(assetId, idx = loadReviewIndex()) {
  if (!assetId) return null;
  if (idx[assetId]) return assetId;
  for (const [key, entry] of Object.entries(idx)) {
    if (Array.isArray(entry?.versions) && entry.versions.some((v) => v.id === assetId)) {
      return key;
    }
  }
  return null;
}

export function getStackForAsset(assetId) {
  const idx = loadReviewIndex();
  const key = findStackKeyForAsset(assetId, idx);
  if (!key || !idx[key]) return null;
  const entry = idx[key];
  return { key, entry, versions: getEntryVersions(entry) };
}

export function saveLocalReview(asset, reviewPayload) {
  if (!asset || !asset.id) return;
  try {
    localStorage.setItem(STORAGE_KEYS.reviewPrefix + asset.id, JSON.stringify(reviewPayload));
    if (asset.localFile) {
      localFileCache.set(asset.id, asset.localFile);
    }
    const idx = loadReviewIndex();
    const stackKey = findStackKeyForAsset(asset.id, idx) || asset.id;
    const prev = idx[stackKey] || null;
    const commentCount = (reviewPayload.comments || []).length;
    const openCount = (reviewPayload.comments || []).filter((c) => !c.resolved).length;
    const updatedAt = reviewPayload.updatedAt || new Date().toISOString();
    const durationMs = asset.durationMs || Math.round((state.duration || 0) * 1000) || prev?.durationMs || 0;

    const freshMeta = {
      id: asset.id,
      name: asset.name,
      source: asset.source,
      size: asset.size || prev?.size || 0,
      width: asset.width || prev?.width || 0,
      height: asset.height || prev?.height || 0,
      durationMs,
      thumbnailLink: asset.thumbnailLink || (stackKey === asset.id ? prev?.thumbnailLink : '') || '',
      webViewLink: asset.webViewLink || '',
      resourceKey: asset.resourceKey || null,
      parents: asset.parents?.length ? asset.parents.slice(0, 3) : prev?.parents || [],
      driveId: asset.driveId || prev?.driveId || null,
      driveReviewFileId: state.driveReviewFileId || (stackKey === asset.id ? prev?.driveReviewFileId : null) || null,
      mimeType: asset.mimeType || 'video/mp4',
      status: reviewPayload.status || 'needs_review',
      commentCount,
      openCount,
      isDemo: Boolean(asset.isDemo),
      demoScene: asset.demoScene || null,
      updatedAt,
    };

    // If this asset lives inside a multi-version stack, update its slot without creating a duplicate card!
    if (prev && Array.isArray(prev.versions) && prev.versions.length > 0) {
      const updatedVersions = prev.versions.map((v, i) =>
        v.id === asset.id
          ? {
              ...v,
              ...freshMeta,
              thumbnailLink: freshMeta.thumbnailLink || v.thumbnailLink || '',
              versionNum: i + 1,
              addedAt: v.addedAt || updatedAt,
              note: v.note || '',
            }
          : { ...v, versionNum: i + 1 }
      );
      const isActive = prev.id === asset.id || stackKey === asset.id;
      const totalComments = updatedVersions.reduce((sum, v) => sum + (Number(v.commentCount) || 0), 0);
      idx[stackKey] = {
        ...prev,
        ...(isActive ? freshMeta : {}),
        thumbnailLink: isActive ? freshMeta.thumbnailLink || prev.thumbnailLink || '' : prev.thumbnailLink || '',
        versions: updatedVersions,
        totalCommentCount: totalComments,
        updatedAt,
        trashed: false,
        trashedAt: null,
      };
    } else {
      // Seed stack from cloud payload if present
      const cloudStack = Array.isArray(reviewPayload.versionStack) && reviewPayload.versionStack.length > 1
        ? reviewPayload.versionStack.map((v, i) =>
            v.id === asset.id ? { ...v, ...freshMeta, versionNum: i + 1 } : { ...v, versionNum: i + 1 }
          )
        : [toVersionDescriptor(freshMeta, 1)];
      idx[stackKey] = {
        ...freshMeta,
        versions: cloudStack,
        totalCommentCount: cloudStack.reduce((sum, v) => sum + (Number(v.commentCount) || 0), 0),
        trashed: false,
        trashedAt: null,
      };
    }
    saveReviewIndex(idx);
  } catch (err) {
    console.warn('Could not persist review locally:', err);
  }
}

export function trashReviewedSession(stackKey) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return null;
  entry.trashed = true;
  entry.trashedAt = new Date().toISOString();
  saveReviewIndex(idx);
  return entry;
}

export function restoreReviewedSession(stackKey) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return null;
  entry.trashed = false;
  entry.trashedAt = null;
  saveReviewIndex(idx);
  return entry;
}

export function permanentlyDeleteReviewedSession(stackKey) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return null;
  const versions = getEntryVersions(entry);
  for (const v of versions) {
    try {
      localStorage.removeItem(STORAGE_KEYS.reviewPrefix + v.id);
    } catch {}
    localFileCache.delete(v.id);
  }
  try {
    localStorage.removeItem(STORAGE_KEYS.reviewPrefix + stackKey);
  } catch {}
  delete idx[stackKey];
  saveReviewIndex(idx);
  return { entry, versions };
}

/**
 * Stack `newAsset` as the next version (V2, V3, ...) on top of `targetStackKey`.
 * If `newAsset` was already a standalone card in `reviewIndex`, its entry (and any
 * versions it already held!) are cleanly merged into the target stack.
 */
export function addVersionToStack(targetStackKey, newAsset, { note = '', copyOpenComments = false } = {}) {
  if (!targetStackKey || !newAsset?.id) return null;
  const idx = loadReviewIndex();
  const target = idx[targetStackKey];
  if (!target) return null;

  if (newAsset.localFile) {
    localFileCache.set(newAsset.id, newAsset.localFile);
  }

  const baseVersions = getEntryVersions(target);
  const existingSourceKey = findStackKeyForAsset(newAsset.id, idx);

  // Prevent dropping a card onto itself or duplicate inside same stack
  if (existingSourceKey === targetStackKey) {
    return setActiveStackVersion(targetStackKey, newAsset.id);
  }

  let incomingVersions = [];
  if (existingSourceKey && idx[existingSourceKey]) {
    incomingVersions = getEntryVersions(idx[existingSourceKey]);
    delete idx[existingSourceKey];
  } else {
    const rev = loadLocalReview(newAsset.id);
    incomingVersions = [
      toVersionDescriptor(
        {
          ...newAsset,
          commentCount: rev?.comments?.length || newAsset.commentCount || 0,
          openCount: (rev?.comments || []).filter((c) => !c.resolved).length,
          status: rev?.status || 'needs_review',
        },
        baseVersions.length + 1,
        note
      ),
    ];
  }

  // Optionally carry unresolved comments forward from the previous active version into the new top version
  const latestIncoming = incomingVersions[incomingVersions.length - 1];
  if (copyOpenComments && latestIncoming) {
    const prevRev = loadLocalReview(target.id);
    const openNotes = (prevRev?.comments || []).filter((c) => !c.resolved);
    if (openNotes.length > 0) {
      const existingNewRev = loadLocalReview(latestIncoming.id) || {
        version: 1,
        app: 'DriveFrame',
        fileId: latestIncoming.id,
        fileName: latestIncoming.name,
        mimeType: latestIncoming.mimeType || 'video/mp4',
        size: latestIncoming.size || 0,
        width: latestIncoming.width || 0,
        height: latestIncoming.height || 0,
        duration: (latestIncoming.durationMs || 0) / 1000,
        fps: prevRev?.fps || 24,
        status: 'needs_review',
        updatedAt: new Date().toISOString(),
        share: { enabled: false, token: '', allowPublicComments: true },
        comments: [],
      };
      const existingIds = new Set((existingNewRev.comments || []).map((c) => c.id));
      for (const c of openNotes) {
        if (!existingIds.has(c.id)) {
          existingNewRev.comments.push(JSON.parse(JSON.stringify(c)));
        }
      }
      localStorage.setItem(STORAGE_KEYS.reviewPrefix + latestIncoming.id, JSON.stringify(existingNewRev));
      latestIncoming.commentCount = existingNewRev.comments.length;
      latestIncoming.openCount = existingNewRev.comments.filter((c) => !c.resolved).length;
    }
  }

  if (note && latestIncoming) {
    latestIncoming.note = note;
  }

  const seen = new Set(baseVersions.map((v) => v.id));
  const merged = [...baseVersions];
  for (const iv of incomingVersions) {
    if (!seen.has(iv.id)) {
      seen.add(iv.id);
      merged.push(iv);
    }
  }
  const numbered = merged.map((v, i) => ({ ...v, versionNum: i + 1 }));
  const top = numbered[numbered.length - 1];
  const nowIso = new Date().toISOString();

  // Promote the newly added version to the top of the card while keeping stackKey stable
  delete idx[targetStackKey];
  const newKey = top.id;
  idx[newKey] = {
    ...top,
    parents: top.parents?.length ? top.parents : target.parents || [],
    versions: numbered,
    totalCommentCount: numbered.reduce((sum, v) => sum + (Number(v.commentCount) || 0), 0),
    updatedAt: nowIso,
    trashed: false,
    trashedAt: null,
  };
  saveReviewIndex(idx);
  return { key: newKey, entry: idx[newKey], versionNum: top.versionNum };
}

export function setActiveStackVersion(stackKey, versionId) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return null;
  const versions = getEntryVersions(entry);
  const chosen = versions.find((v) => v.id === versionId);
  if (!chosen) return null;

  delete idx[stackKey];
  idx[chosen.id] = {
    ...chosen,
    parents: chosen.parents?.length ? chosen.parents : entry.parents || [],
    versions,
    totalCommentCount: versions.reduce((sum, v) => sum + (Number(v.commentCount) || 0), 0),
    updatedAt: entry.updatedAt || new Date().toISOString(),
    trashed: Boolean(entry.trashed),
    trashedAt: entry.trashedAt || null,
  };
  saveReviewIndex(idx);
  return { key: chosen.id, entry: idx[chosen.id], versionNum: chosen.versionNum };
}

/**
 * Separate a single version out of a stack into its own standalone Reviewed card.
 */
export function unstackVersionFromStack(stackKey, versionId) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return null;
  const versions = getEntryVersions(entry);
  if (versions.length <= 1) return null;
  const removed = versions.find((v) => v.id === versionId);
  if (!removed) return null;
  const remaining = versions.filter((v) => v.id !== versionId).map((v, i) => ({ ...v, versionNum: i + 1 }));
  const nextTop = remaining[remaining.length - 1];

  delete idx[stackKey];
  idx[nextTop.id] = {
    ...nextTop,
    versions: remaining,
    totalCommentCount: remaining.reduce((sum, v) => sum + (Number(v.commentCount) || 0), 0),
    updatedAt: new Date().toISOString(),
    trashed: Boolean(entry.trashed),
    trashedAt: entry.trashedAt || null,
  };
  const standalone = { ...removed, versionNum: 1 };
  idx[standalone.id] = {
    ...standalone,
    versions: [standalone],
    totalCommentCount: Number(standalone.commentCount) || 0,
    updatedAt: standalone.addedAt || new Date().toISOString(),
    trashed: false,
    trashedAt: null,
  };
  saveReviewIndex(idx);
  return { remainingKey: nextTop.id, standaloneKey: standalone.id };
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function showToast(message, type = 'info', duration = 3200, action = null) {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const dotColor =
    type === 'success'
      ? 'var(--emerald-bright)'
      : type === 'error'
      ? 'var(--crimson-bright)'
      : type === 'warn'
      ? 'var(--amber-bright)'
      : 'var(--accent-hover)';
  el.innerHTML = `<span class="status-dot" style="background:${dotColor};width:7px;height:7px;flex-shrink:0;"></span><span class="toast-msg"></span>`;
  el.querySelector('.toast-msg').textContent = message;

  const dismiss = () => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  };

  if (action?.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      action.onClick();
      dismiss();
    });
    el.appendChild(btn);
  }

  container.appendChild(el);
  setTimeout(dismiss, duration);
}
