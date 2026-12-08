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

  // Active review asset
  asset: null,
  companionRenditions: [], // Sibling 1080p/720p/Proxy versions auto-linked in same Drive folder
  activeStreamFileId: null, // May point to a 1080p companion while comments stay tied to asset.id!
  // { id, name, source: 'drive'|'local'|'demo'|'bridge', size, mimeType, width, height, durationMs, fps, webViewLink, thumbnailLink, resourceKey, localFile, demoScene }
  playbackMode: 'direct', // 'direct' | 'blob' | 'proxy' | 'local' | 'demo' | 'companion:<id>'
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

export function saveLocalReview(asset, reviewPayload) {
  if (!asset || !asset.id) return;
  try {
    localStorage.setItem(STORAGE_KEYS.reviewPrefix + asset.id, JSON.stringify(reviewPayload));
    const idx = loadReviewIndex();
    idx[asset.id] = {
      id: asset.id,
      name: asset.name,
      source: asset.source,
      size: asset.size || 0,
      width: asset.width || 0,
      height: asset.height || 0,
      durationMs: asset.durationMs || Math.round((state.duration || 0) * 1000),
      thumbnailLink: asset.thumbnailLink || '',
      webViewLink: asset.webViewLink || '',
      mimeType: asset.mimeType || 'video/mp4',
      status: reviewPayload.status || 'needs_review',
      commentCount: (reviewPayload.comments || []).length,
      openCount: (reviewPayload.comments || []).filter((c) => !c.resolved).length,
      updatedAt: reviewPayload.updatedAt || new Date().toISOString(),
    };
    localStorage.setItem(STORAGE_KEYS.reviewIndex, JSON.stringify(idx));
  } catch (err) {
    console.warn('Could not persist review locally:', err);
  }
}

export function loadReviewIndex() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.reviewIndex) || '{}');
  } catch {
    return {};
  }
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function showToast(message, type = 'info', duration = 3200) {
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
  el.innerHTML = `<span class="status-dot" style="background:${dotColor};width:7px;height:7px;"></span><span></span>`;
  el.lastElementChild.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, duration);
}
