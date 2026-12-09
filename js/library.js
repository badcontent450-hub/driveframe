/**
 * Google Drive Video Library Vault — Browse My Drive, Folders, Shared Drives,
 * Recent, Starred, Reviewed (with Frame.io 3-dot Menu, Trash/Restore,
 * Drag-and-Drop Version Stacking & Upload), Demo Showcase & Local Files.
 */

import {
  state,
  emit,
  localFileCache,
  loadReviewIndex,
  getEntryVersions,
  getStackForAsset,
  trashReviewedSession,
  restoreReviewedSession,
  permanentlyDeleteReviewedSession,
  addVersionToStack,
  setActiveStackVersion,
  unstackVersionFromStack,
  showToast,
} from './state.js';
import {
  isSignedIn,
  listDriveItems,
  listSharedDrives,
  getDriveFileMetadata,
  setDriveFileTrashed,
  uploadVideoVersionToDrive,
  signInGoogle,
} from './driveApi.js';
import { syncTokenToServiceWorker } from './streamEngine.js';
import {
  classifyResolution,
  formatBytes,
  formatDurationShort,
  formatRelativeTime,
  getInitials,
  parseDriveFileId,
} from './timecode.js';
import { DEMO_ASSETS } from './demoData.js';
import { openSetupModal, getCanonicalAppUrl } from './setupModal.js';

const CARD_DRAG_MIME = 'application/x-driveframe-card';
const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi|mts|m2ts)$/i;

let searchDebounce = null;
let openMenuAnchorBtn = null;
let openMenuStackKey = null;
let activeVersionStackKey = null;
let pendingVersionFile = null;
let activeUploadAbort = null;
let currentDraggedStackKey = null;

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isVideoFile(file) {
  return Boolean(file && (file.type?.startsWith('video/') || VIDEO_EXT_RE.test(file.name || '')));
}

function hydrateAssetForOpen(v) {
  if (!v) return null;
  if (v.source === 'demo' || v.isDemo) {
    const demo = DEMO_ASSETS.find((d) => d.id === v.id);
    if (demo) return demo;
  }
  const cachedLocal = v.localFile || localFileCache.get(v.id) || null;
  if (cachedLocal) return { ...v, localFile: cachedLocal };
  return v;
}

function openReviewedAsset(v, initialTime = 0) {
  const hydrated = hydrateAssetForOpen(v);
  if (!hydrated) return;
  if (hydrated.source === 'local' && !hydrated.localFile) {
    showToast('Re-drop that local file from disk to resume reviewing its saved annotations.', 'info', 3600);
    document.getElementById('localFileInput')?.click();
    return;
  }
  if (hydrated.source === 'drive' && !isSignedIn() && !state.localBridgeAvailable) {
    window.__dfOpenDriveFileId?.(hydrated.id, hydrated.resourceKey || null, initialTime);
    return;
  }
  const t = initialTime > 0 ? initialTime : hydrated.isDemo && hydrated.id === 'demo_nordic_cut_4k' ? 1.5 : 0;
  window.__dfOpenAsset?.(hydrated, t);
}

export function initLibrary({ onOpenAsset, onOpenDriveFileId, onOpenLocalFile }) {
  const triggerConnect = async () => {
    if (!state.clientId) {
      openSetupModal('connect');
      return;
    }
    try {
      await signInGoogle({ prompt: '' });
      await syncTokenToServiceWorker();
      showToast(`Connected as ${state.user?.email || state.user?.name || 'Google Drive'}`, 'success');
      emit('drive:connected');
    } catch (err) {
      showToast(err.message || 'Could not sign in — verify OAuth Client ID.', 'warn', 4200);
      openSetupModal('connect');
    }
  };

  document.getElementById('navConnectDriveBtn')?.addEventListener('click', triggerConnect);
  document.getElementById('heroConnectBtn')?.addEventListener('click', triggerConnect);
  document.getElementById('libSetupBtn')?.addEventListener('click', () => openSetupModal('connect'));
  document.getElementById('navOpenWithSetupBtn')?.addEventListener('click', () => openSetupModal('openwith'));
  document.getElementById('accountSettingsBtn')?.addEventListener('click', () => openSetupModal('connect'));

  const pickLocal = () => document.getElementById('localFileInput')?.click();
  document.getElementById('navOpenLocalBtn')?.addEventListener('click', pickLocal);
  document.getElementById('heroLocalBtn')?.addEventListener('click', pickLocal);
  document.getElementById('localFileInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onOpenLocalFile(file);
  });

  const openDemo = () => onOpenAsset(DEMO_ASSETS[0], 1.5);
  document.getElementById('heroDemoBtn')?.addEventListener('click', openDemo);
  document.getElementById('navDemoStudioBtn')?.addEventListener('click', openDemo);

  // Paste Google Drive URL / File ID bar
  document.getElementById('pasteUrlForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('pasteUrlInput');
    const id = parseDriveFileId(inp?.value || '');
    if (!id) {
      showToast('Paste a valid Google Drive video URL (e.g. drive.google.com/file/d/…/view) or File ID.', 'warn');
      return;
    }
    onOpenDriveFileId(id);
  });

  // Navigation source items
  document.querySelectorAll('.library-nav .nav-item[data-source]').forEach((btn) => {
    btn.addEventListener('click', () => selectSource(btn.dataset.source));
  });

  document.getElementById('libRefreshBtn')?.addEventListener('click', () => refreshLibrary(false, { force: true }));

  document.getElementById('libSearchInput')?.addEventListener('input', (e) => {
    state.librarySearch = e.target.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      if (state.librarySource !== 'reviewed' && (isSignedIn() || state.localBridgeAvailable)) {
        refreshLibrary();
      } else {
        renderLibraryContent();
      }
    }, 220);
  });

  document.getElementById('libResFilter')?.addEventListener('change', (e) => {
    state.libraryResFilter = e.target.value;
    renderLibraryContent();
  });

  document.getElementById('libSortSelect')?.addEventListener('change', (e) => {
    state.librarySort = e.target.value;
    if (state.librarySource !== 'reviewed' && (isSignedIn() || state.localBridgeAvailable)) {
      refreshLibrary();
    } else {
      renderLibraryContent();
    }
  });

  document.getElementById('viewGridBtn')?.addEventListener('click', () => setLibraryViewMode('grid'));
  document.getElementById('viewListBtn')?.addEventListener('click', () => setLibraryViewMode('list'));

  // Dismiss floating 3-dot card menu on outside click / scroll / resize
  document.addEventListener('click', (e) => {
    const menu = document.getElementById('cardActionMenu');
    if (!menu || menu.classList.contains('hidden')) return;
    if (e.target?.closest?.('#cardActionMenu') || e.target?.closest?.('.card-menu-btn')) return;
    closeCardActionMenu();
  });
  document.querySelector('.library-scroll')?.addEventListener('scroll', closeCardActionMenu, { passive: true });
  window.addEventListener('resize', closeCardActionMenu);

  // Review Studio topbar version switcher (V1 / V2 / + Add Version…)
  document.getElementById('reviewVersionSelect')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    if (!state.asset) return;
    if (val === '__add__') {
      renderReviewVersionSelect();
      openVersionModalForAsset(state.asset.id);
      return;
    }
    const stack = getStackForAsset(state.asset.id);
    if (!stack) return;
    const target = stack.versions.find((v) => v.id === val);
    if (!target || target.id === state.asset.id) return;
    const keepTime = state.currentTime || 0;
    setActiveStackVersion(stack.key, target.id);
    openReviewedAsset(target, keepTime);
    showToast(`Switched to V${target.versionNum}: ${target.name}`, 'info', 2600);
  });

  initVersionModal();

  // Store callback references for card clicks & signed-out Reviewed cards
  window.__dfOpenAsset = onOpenAsset;
  window.__dfOpenDriveFileId = onOpenDriveFileId;
  updateAccountCard();
  renderLibraryContent();
}

function setLibraryViewMode(mode) {
  state.libraryViewMode = mode;
  document.getElementById('viewGridBtn')?.classList.toggle('active', mode === 'grid');
  document.getElementById('viewListBtn')?.classList.toggle('active', mode === 'list');
  renderLibraryContent();
}

export function selectSource(source, label = null) {
  closeCardActionMenu();
  state.librarySource = source;
  if (source === 'mydrive') {
    state.folderStack = [{ id: 'root', name: 'My Drive' }];
  } else if (source.startsWith('drive:')) {
    const driveId = source.slice('drive:'.length);
    const drv = state.sharedDrives.find((d) => d.id === driveId);
    state.folderStack = [{ id: driveId, name: label || drv?.name || 'Shared Drive' }];
  } else {
    state.folderStack = [];
  }

  document.querySelectorAll('.library-nav .nav-item[data-source]').forEach((b) => {
    b.classList.toggle('active', b.dataset.source === source);
  });
  refreshLibrary();
}

export function updateAccountCard() {
  const connected = isSignedIn();
  const bridge = state.localBridgeAvailable && !connected;
  const av = document.getElementById('accountAvatar');
  const nm = document.getElementById('accountName');
  const sb = document.getElementById('accountSub');
  const navBtn = document.getElementById('navConnectDriveBtn');
  const hero = document.getElementById('libraryHeroBanner');

  if (connected && state.user) {
    if (av) {
      av.innerHTML = state.user.picture
        ? `<img src="${esc(state.user.picture)}" alt="" referrerpolicy="no-referrer" />`
        : esc(getInitials(state.user.name));
    }
    if (nm) nm.textContent = state.user.name;
    if (sb) sb.textContent = state.user.email || 'Connected to Drive';
    if (navBtn) {
      navBtn.innerHTML = `<span class="status-dot" style="background:#064e3b"></span><span>Drive Connected</span>`;
      navBtn.className = 'btn btn-secondary';
    }
    hero?.classList.add('hidden');
  } else if (bridge) {
    if (av) av.textContent = 'GD';
    if (nm) nm.textContent = state.user?.name || 'Local Drive Bridge';
    if (sb) sb.textContent = 'Live via gdrive CLI (206)';
    if (navBtn) {
      navBtn.innerHTML = `<span>Connect OAuth (Browser)</span>`;
      navBtn.className = 'btn btn-secondary';
    }
    hero?.classList.add('hidden');
  } else {
    if (av) av.textContent = 'DF';
    if (nm) nm.textContent = 'Not connected';
    if (sb) sb.textContent = state.clientId ? 'Client ID ready · Sign in' : 'Direct original stream';
    if (navBtn) {
      navBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 19.5h20L12 2z"/></svg><span>${state.clientId ? 'Sign in with Google' : 'Connect Google Drive'}</span>`;
      navBtn.className = 'btn btn-primary';
    }
    hero?.classList.remove('hidden');
  }

  const allIdx = Object.values(loadReviewIndex());
  const activeCount = allIdx.filter((item) => !item?.trashed).length;
  const rBadge = document.getElementById('badgeReviewedCount');
  if (rBadge) rBadge.textContent = String(activeCount);
}

export async function loadSharedDrivesSidebar() {
  const sec = document.getElementById('sharedDrivesSection');
  const list = document.getElementById('sharedDrivesList');
  if (!sec || !list) return;
  if (!isSignedIn() && !state.localBridgeAvailable) {
    sec.classList.add('hidden');
    return;
  }
  try {
    state.sharedDrives = await listSharedDrives();
    if (!state.sharedDrives.length) {
      sec.classList.add('hidden');
      return;
    }
    sec.classList.remove('hidden');
    list.innerHTML = '';
    for (const d of state.sharedDrives) {
      const btn = document.createElement('button');
      btn.className = `nav-item${state.librarySource === `drive:${d.id}` ? ' active' : ''}`;
      btn.dataset.source = `drive:${d.id}`;
      btn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="6" width="20" height="12" rx="2"/><line x1="6" y1="12" x2="6.01" y2="12"/></svg>
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(d.name)}</span>
      `;
      btn.addEventListener('click', () => selectSource(`drive:${d.id}`, d.name));
      list.appendChild(btn);
    }
  } catch {
    sec.classList.add('hidden');
  }
}

const LIST_CACHE_TTL_MS = 45_000;
const LIST_CACHE_MAX_ENTRIES = 12;
const driveListCache = new Map();

export function clearLibraryListCache() {
  driveListCache.clear();
}

export async function refreshLibrary(append = false, { force = false } = {}) {
  closeCardActionMenu();
  updateAccountCard();

  if (state.librarySource === 'reviewed') {
    state.folders = [];
    state.nextPageToken = null;
    const idx = loadReviewIndex();
    const showTrash = state.reviewedTab === 'trash';
    state.videos = Object.entries(idx)
      .filter(([, item]) => Boolean(item?.trashed) === showTrash)
      .map(([key, item]) => ({ ...item, _stackKey: key }))
      .sort((a, b) => new Date(b.trashedAt || b.updatedAt || 0) - new Date(a.trashedAt || a.updatedAt || 0));
    renderLibraryContent();
    return;
  }

  if (!isSignedIn() && !state.localBridgeAvailable) {
    driveListCache.clear();
    state.folders = [];
    state.videos = [];
    state.nextPageToken = null;
    renderLibraryContent();
    return;
  }

  const currentFolder = state.folderStack[state.folderStack.length - 1]?.id || 'root';
  const cacheKey = `${state.librarySource}|${currentFolder}|${state.librarySearch.trim()}|${state.librarySort}`;
  if (!append && !force) {
    const cached = driveListCache.get(cacheKey);
    if (cached && Date.now() - cached.at < LIST_CACHE_TTL_MS) {
      state.folders = cached.folders;
      state.videos = cached.videos;
      state.nextPageToken = cached.nextPageToken;
      state.libraryLoading = false;
      renderLibraryContent();
      return;
    }
  }

  state.libraryLoading = true;
  if (!append) renderLibraryContent();

  try {
    const res = await listDriveItems({
      source: state.librarySource,
      folderId: currentFolder,
      search: state.librarySearch,
      sort: state.librarySort,
      pageToken: append ? state.nextPageToken : null,
    });
    if (append) {
      state.videos = [...state.videos, ...res.videos];
    } else {
      state.folders = res.folders;
      state.videos = res.videos;
    }
    state.nextPageToken = res.nextPageToken;
    driveListCache.delete(cacheKey);
    driveListCache.set(cacheKey, {
      folders: state.folders,
      videos: state.videos,
      nextPageToken: state.nextPageToken,
      at: Date.now(),
    });
    if (driveListCache.size > LIST_CACHE_MAX_ENTRIES) {
      const oldestKey = driveListCache.keys().next().value;
      if (oldestKey !== undefined) driveListCache.delete(oldestKey);
    }
    if (state.librarySource === 'all' && !state.librarySearch) {
      const b = document.getElementById('badgeAllCount');
      if (b) b.textContent = res.nextPageToken ? `${state.videos.length}+` : String(state.videos.length);
    }
  } catch (err) {
    showToast(`Could not load Drive videos: ${err.message}`, 'error', 4200);
  } finally {
    state.libraryLoading = false;
    renderLibraryContent();
  }
}

function renderBreadcrumbs() {
  const el = document.getElementById('libraryBreadcrumbs');
  if (!el) return;
  const titles = {
    all: 'All Videos',
    recent: 'Recent',
    mydrive: 'My Drive',
    shared: 'Shared with me',
    starred: 'Starred',
    reviewed: 'Reviewed',
  };

  if (!isSignedIn() && !state.localBridgeAvailable && state.librarySource !== 'reviewed') {
    el.innerHTML = `<span class="crumb-btn current">Demo Showcase</span>`;
    return;
  }

  if (state.folderStack.length > 0 && !state.librarySearch.trim()) {
    el.innerHTML = '';
    state.folderStack.forEach((f, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '/';
        el.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.className = `crumb-btn${idx === state.folderStack.length - 1 ? ' current' : ''}`;
      btn.textContent = f.name;
      btn.addEventListener('click', () => {
        if (idx === state.folderStack.length - 1) return;
        state.folderStack = state.folderStack.slice(0, idx + 1);
        refreshLibrary();
      });
      el.appendChild(btn);
    });
    return;
  }

  const label = state.librarySearch.trim()
    ? `Search: “${state.librarySearch.trim()}”`
    : titles[state.librarySource] || 'Videos';
  el.innerHTML = `<span class="crumb-btn current">${esc(label)}</span>`;
}

function applyClientFilters(list) {
  const q = state.librarySearch.trim().toLowerCase();
  const rf = state.libraryResFilter;
  const isReviewed = state.librarySource === 'reviewed';
  const out = list.filter((v) => {
    if (q && (isReviewed || (!isSignedIn() && !state.localBridgeAvailable))) {
      const vers = getEntryVersions(v);
      const anyMatch =
        String(v.name || '').toLowerCase().includes(q) ||
        vers.some((ver) => String(ver.name || '').toLowerCase().includes(q));
      if (!anyMatch) return false;
    }
    const longSide = Math.max(v.width || 0, v.height || 0);
    if (rf === '4k' && longSide < 3600) return false;
    if (rf === '1080p' && (longSide < 1800 || longSide >= 3600)) return false;
    if (rf === 'vertical' && !(v.height > v.width && v.width > 0)) return false;
    return true;
  });

  if (state.librarySort === 'name') {
    out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  } else if (state.librarySort === 'size') {
    out.sort((a, b) => (b.size || 0) - (a.size || 0));
  } else {
    out.sort(
      (a, b) =>
        new Date(b.trashedAt || b.modifiedTime || b.updatedAt || 0) -
        new Date(a.trashedAt || a.modifiedTime || a.updatedAt || 0)
    );
  }
  return out;
}

export function renderLibraryContent() {
  renderBreadcrumbs();
  const root = document.getElementById('libraryContent');
  if (!root) return;

  if (state.libraryLoading) {
    root.innerHTML = `
      <div class="empty-state" style="padding:72px 20px;">
        <div class="spinner"></div>
        <h3>Loading videos from Google Drive…</h3>
        <p>Fetching video metadata across My Drive and Shared Drives.</p>
      </div>`;
    return;
  }

  const connected = isSignedIn() || state.localBridgeAvailable;
  const isReviewedView = state.librarySource === 'reviewed';
  const reviewIdx = loadReviewIndex();
  const sourceVideos = isReviewedView ? state.videos : connected ? state.videos : DEMO_ASSETS;
  const videos = applyClientFilters(sourceVideos);

  root.innerHTML = '';

  // Pending Drive ?state= / ?fileId= banner if user arrived via "Open with" before signing in
  if (state.pendingDriveOpen && !connected) {
    const pBanner = document.createElement('div');
    pBanner.className = 'notice-box amber';
    pBanner.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;';
    pBanner.innerHTML = `
      <div><strong>Google Drive video queued:</strong> <code class="mono">${esc(state.pendingDriveOpen.fileId)}</code> — sign in with Google to open it in original quality.</div>
      <button class="btn btn-amber btn-sm" id="pendingSignInBtn">Sign In &amp; Open</button>
    `;
    pBanner.querySelector('#pendingSignInBtn')?.addEventListener('click', () => {
      if (state.clientId) document.getElementById('navConnectDriveBtn')?.click();
      else openSetupModal('connect');
    });
    root.appendChild(pBanner);
  }

  // Folders grid (when browsing My Drive or a Shared Drive)
  if (state.folders.length > 0 && !state.librarySearch.trim()) {
    const title = document.createElement('div');
    title.className = 'media-section-title';
    title.textContent = `Folders (${state.folders.length})`;
    root.appendChild(title);

    const fg = document.createElement('div');
    fg.className = 'folder-grid';
    for (const f of state.folders) {
      const btn = document.createElement('button');
      btn.className = 'folder-card';
      btn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>
        <span class="folder-name" title="${esc(f.name)}">${esc(f.name)}</span>
      `;
      btn.addEventListener('click', () => {
        state.folderStack.push({ id: f.id, name: f.name });
        refreshLibrary();
      });
      fg.appendChild(btn);
    }
    root.appendChild(fg);
  }

  // Reviewed Active / Trash tab switcher + Drag & Drop Version Tip
  if (isReviewedView) {
    const allEntries = Object.values(reviewIdx);
    const activeTotal = allEntries.filter((x) => !x?.trashed).length;
    const trashTotal = allEntries.filter((x) => Boolean(x?.trashed)).length;

    const bar = document.createElement('div');
    bar.className = 'reviewed-header-bar';
    bar.innerHTML = `
      <div class="reviewed-tabs" role="tablist" aria-label="Reviewed sessions filter">
        <button type="button" id="reviewedTabActive" class="reviewed-tab-btn${state.reviewedTab === 'active' ? ' active' : ''}" role="tab" aria-selected="${state.reviewedTab === 'active'}">
          <span>Active</span>
          <span class="nav-item-badge">${activeTotal}</span>
        </button>
        <button type="button" id="reviewedTabTrash" class="reviewed-tab-btn trash-tab${state.reviewedTab === 'trash' ? ' active' : ''}" role="tab" aria-selected="${state.reviewedTab === 'trash'}">
          <span>Trash</span>
          <span class="nav-item-badge">${trashTotal}</span>
        </button>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        ${
          state.reviewedTab === 'active'
            ? `<span class="reviewed-drag-tip">Drag a video file or another card onto any video to stack a new version (V2, V3…)</span>`
            : `<span class="reviewed-drag-tip">Original Google Drive videos are always kept safe — restore sessions anytime.</span>`
        }
        ${
          state.reviewedTab === 'trash' && trashTotal > 0
            ? `<button type="button" id="emptyReviewedTrashBtn" class="btn btn-ghost btn-sm" style="color:var(--crimson-bright);font-size:11px;">Empty Trash</button>`
            : ''
        }
      </div>
    `;
    bar.querySelector('#reviewedTabActive')?.addEventListener('click', () => {
      if (state.reviewedTab === 'active') return;
      state.reviewedTab = 'active';
      refreshLibrary();
    });
    bar.querySelector('#reviewedTabTrash')?.addEventListener('click', () => {
      if (state.reviewedTab === 'trash') return;
      state.reviewedTab = 'trash';
      refreshLibrary();
    });
    bar.querySelector('#emptyReviewedTrashBtn')?.addEventListener('click', async () => {
      if (!confirm(`Permanently delete all ${trashTotal} trashed review session(s)?\n\nSaved comments/annotations will be removed. Your original Google Drive video files will NOT be deleted.`)) {
        return;
      }
      const curIdx = loadReviewIndex();
      for (const [key, entry] of Object.entries(curIdx)) {
        if (!entry?.trashed) continue;
        const removed = permanentlyDeleteReviewedSession(key);
        if (isSignedIn() && removed?.versions) {
          for (const ver of removed.versions) {
            if (ver.driveReviewFileId) setDriveFileTrashed(ver.driveReviewFileId, true);
          }
        }
      }
      showToast('Emptied Reviewed Trash (Drive video files untouched).', 'info');
      refreshLibrary();
    });
    root.appendChild(bar);
  } else {
    const vTitle = document.createElement('div');
    vTitle.className = 'media-section-title';
    vTitle.textContent = connected
      ? `Videos (${videos.length}${state.nextPageToken ? '+' : ''})`
      : `Demo Showcase Cuts (${videos.length}) — Try Frame-by-Frame Drawing Right Now`;
    root.appendChild(vTitle);
  }

  if (!videos.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    if (isReviewedView && state.reviewedTab === 'trash') {
      empty.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        <h3>Trash is empty</h3>
        <p>Deleted review sessions appear here so you can restore them anytime with all comments, drawings, and version history intact.</p>
      `;
    } else if (isReviewedView) {
      empty.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <h3>No reviewed videos yet</h3>
        <p>Open any Google Drive, local, or demo video and add a comment — it appears here with 3-dot management &amp; drag-and-drop version stacking.</p>
      `;
    } else {
      empty.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
        <h3>No videos match this view</h3>
        <p>${
          state.libraryResFilter !== 'all'
            ? 'Note: Google Drive only populates pixel dimensions after processing a video. Switch filter to “All Resolutions” to view freshly uploaded files.'
            : 'Try another folder, clear search, paste a Drive link above, or drop a local video file onto this window.'
        }</p>
      `;
    }
    root.appendChild(empty);
    return;
  }

  if (state.libraryViewMode === 'list') {
    const listWrap = document.createElement('div');
    listWrap.className = 'media-list';
    for (const v of videos) {
      listWrap.appendChild(buildVideoListRow(v, reviewIdx[v._stackKey || v.id], isReviewedView));
    }
    root.appendChild(listWrap);
  } else {
    const grid = document.createElement('div');
    grid.className = 'media-grid';
    for (const v of videos) {
      grid.appendChild(buildVideoCard(v, reviewIdx[v._stackKey || v.id], isReviewedView));
    }
    root.appendChild(grid);
  }

  if (state.nextPageToken && connected && !isReviewedView) {
    const moreWrap = document.createElement('div');
    moreWrap.style.cssText = 'display:flex;justify-content:center;padding:22px 0 8px;';
    const btn = document.createElement('button');
    btn.className = 'btn btn-secondary';
    btn.textContent = 'Load more videos from Google Drive';
    btn.addEventListener('click', () => refreshLibrary(true));
    moreWrap.appendChild(btn);
    root.appendChild(moreWrap);
  }
}

/* ==========================================================================
   CARD & ROW DRAG-AND-DROP VERSION STACKING (FRAME.IO STYLE)
   ========================================================================== */

function attachVersionDragAndDrop(el, stackKey, versionCount, isTrashed) {
  if (isTrashed || !stackKey) return;
  el.dataset.versionDrop = stackKey;
  el.draggable = true;

  let enterCount = 0;

  el.addEventListener('dragstart', (e) => {
    if (e.target?.closest?.('.card-menu-btn')) {
      e.preventDefault();
      return;
    }
    closeCardActionMenu();
    currentDraggedStackKey = stackKey;
    el.classList.add('drag-source');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(CARD_DRAG_MIME, stackKey);
      e.dataTransfer.setData('text/plain', stackKey);
    } catch {}
  });

  el.addEventListener('dragend', () => {
    currentDraggedStackKey = null;
    enterCount = 0;
    el.classList.remove('drag-source', 'drop-target');
    document.querySelectorAll('.drop-target').forEach((node) => node.classList.remove('drop-target'));
  });

  const canAcceptDrop = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (types.includes(CARD_DRAG_MIME) || currentDraggedStackKey) {
      return Boolean(currentDraggedStackKey && currentDraggedStackKey !== stackKey);
    }
    return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain');
  };

  const updateDropLabel = (e) => {
    const lbl = el.querySelector('.card-drop-label');
    if (!lbl) return;
    const nextV = versionCount + 1;
    const isCard = Boolean(currentDraggedStackKey && currentDraggedStackKey !== stackKey);
    lbl.textContent = isCard ? `Stack as V${nextV}` : `Drop to add V${nextV}`;
  };

  el.addEventListener('dragenter', (e) => {
    if (!canAcceptDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    enterCount++;
    updateDropLabel(e);
    el.classList.add('drop-target');
  });

  el.addEventListener('dragover', (e) => {
    if (!canAcceptDrop(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = currentDraggedStackKey ? 'move' : 'copy';
    el.classList.add('drop-target');
  });

  el.addEventListener('dragleave', (e) => {
    if (!el.classList.contains('drop-target')) return;
    e.stopPropagation();
    enterCount = Math.max(0, enterCount - 1);
    if (enterCount === 0) el.classList.remove('drop-target');
  });

  el.addEventListener('drop', async (e) => {
    enterCount = 0;
    el.classList.remove('drop-target');
    document.getElementById('dropOverlay')?.classList.add('hidden');

    // 1. Card-onto-card Frame.io stack merge
    const draggedKey = e.dataTransfer?.getData(CARD_DRAG_MIME) || currentDraggedStackKey;
    if (draggedKey && draggedKey !== stackKey) {
      e.preventDefault();
      e.stopPropagation();
      currentDraggedStackKey = null;
      const idx = loadReviewIndex();
      const draggedEntry = idx[draggedKey];
      if (!draggedEntry) return;
      const res = addVersionToStack(stackKey, draggedEntry);
      if (res) {
        showToast(
          `Stacked "${draggedEntry.name}" as V${res.versionNum}!`,
          'success',
          4200,
          {
            label: 'Unstack',
            onClick: () => {
              unstackVersionFromStack(res.key, draggedEntry.id);
              refreshLibrary();
              showToast('Version separated back into its own card.', 'info', 2400);
            },
          }
        );
        refreshLibrary();
      }
      return;
    }

    // 2. Dropped local video file directly from PC / Finder / Explorer
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      const vid = files.find(isVideoFile);
      if (!vid) {
        showToast('Drop a video file (.mp4, .mov, .webm, .mkv, .m4v) to add a new version.', 'warn');
        return;
      }
      openVersionModal(stackKey, vid);
      return;
    }

    // 3. Dropped Google Drive video URL from another tab
    const rawUrl = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '';
    const driveId = parseDriveFileId(rawUrl.trim());
    if (driveId && driveId !== stackKey) {
      e.preventDefault();
      e.stopPropagation();
      await stackDriveFileById(stackKey, driveId);
    }
  });
}

function buildVideoCard(v, revMeta, isReviewedView = false) {
  const res = classifyResolution(v.width, v.height);
  const stackKey = v._stackKey || v.id;
  const versions = getEntryVersions(revMeta || v);
  const isStack = versions.length > 1;
  const activeVer = versions.find((item) => item.id === v.id) || versions[versions.length - 1];
  const isTrashed = Boolean(v.trashed || revMeta?.trashed);
  const commentTotal = isStack
    ? Number(revMeta?.totalCommentCount ?? v.totalCommentCount ?? revMeta?.commentCount ?? 0)
    : Number(revMeta?.commentCount ?? v.commentCount ?? 0);

  const card = document.createElement('article');
  card.className = `video-card${isStack ? ' is-stack' : ''}${isTrashed ? ' is-trashed' : ''}`;
  card.tabIndex = 0;
  card.dataset.cardId = stackKey;

  const statusColor =
    revMeta?.status === 'approved'
      ? 'var(--emerald-bright)'
      : revMeta?.status === 'changes_requested'
      ? 'var(--crimson-bright)'
      : revMeta?.status === 'in_progress'
      ? 'var(--accent-hover)'
      : null;

  const showMenuBtn = isReviewedView || Boolean(revMeta);

  card.innerHTML = `
    <div class="video-thumb-wrap">
      ${
        v.thumbnailLink
          ? `<img class="video-thumb" src="${esc(v.thumbnailLink)}" alt="${esc(v.name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
          : `<div class="video-thumb-fallback">
               <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
               <span class="mono" style="font-size:10px;">${esc((v.mimeType || 'VIDEO').split('/')[1]?.toUpperCase() || 'MP4')}</span>
             </div>`
      }
      <div class="video-thumb-scrim"></div>
      <div class="thumb-top-left">
        ${isStack ? `<span class="thumb-chip version-chip" title="Version stack (${versions.length} versions) — click ⋮ to switch or add">V${activeVer?.versionNum || versions.length} · ${versions.length}</span>` : ''}
        ${isTrashed ? `<span class="thumb-chip trash-chip">TRASH</span>` : ''}
        <span class="thumb-chip ${res.tier === 'uhd' ? 'uhd' : res.tier === 'fhd' ? 'fhd' : ''}">${esc(res.label)}</span>
        ${v.isDemo ? `<span class="thumb-chip demo">DEMO</span>` : ''}
      </div>
      <div class="thumb-top-right">
        ${commentTotal ? `<span class="thumb-chip" title="${commentTotal} total review comment${commentTotal === 1 ? '' : 's'}">💬 ${commentTotal}</span>` : ''}
      </div>
      <span class="thumb-duration">${esc(formatDurationShort(v.durationMs, true))}</span>
      <div class="thumb-play-hover">
        <div class="thumb-play-circle">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </div>
      </div>
      ${
        isReviewedView && !isTrashed
          ? `<div class="card-drop-overlay">
               <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--accent-hover)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
               <span class="card-drop-label">Drop to add V${versions.length + 1}</span>
             </div>`
          : ''
      }
    </div>
    <div class="video-card-body">
      <div class="video-card-title" title="${esc(v.name)}">${esc(v.name)}</div>
      <div class="video-card-meta">
        <div class="video-card-specs">
          ${statusColor ? `<span class="status-dot" style="background:${statusColor}"></span>` : ''}
          <span>${esc(formatBytes(v.size))}</span>
          ${res.dims ? `<span>· ${esc(res.dims)}</span>` : ''}
        </div>
        <div class="video-card-meta-right">
          <span>${esc(formatRelativeTime(isTrashed ? v.trashedAt || v.updatedAt : v.modifiedTime || v.updatedAt))}</span>
          ${
            showMenuBtn
              ? `<button type="button" class="card-menu-btn" data-menu-key="${esc(stackKey)}" title="Session options (Add version, Delete, Restore)" aria-label="Session options for ${esc(v.name)}" aria-haspopup="menu">
                   <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
                 </button>`
              : ''
          }
        </div>
      </div>
    </div>
  `;

  // Fallback gracefully if Drive thumbnail returns 403/404
  const img = card.querySelector('.video-thumb');
  img?.addEventListener('error', () => {
    img.replaceWith(
      Object.assign(document.createElement('div'), {
        className: 'video-thumb-fallback',
        innerHTML: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>`,
      })
    );
  });

  const menuBtn = card.querySelector('.card-menu-btn');
  menuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCardActionMenu(menuBtn, stackKey, isTrashed);
  });

  if (isReviewedView) {
    attachVersionDragAndDrop(card, stackKey, versions.length, isTrashed);
  }

  const open = () => {
    if (isTrashed) {
      if (menuBtn) toggleCardActionMenu(menuBtn, stackKey, true);
      return;
    }
    openReviewedAsset(v);
  };
  card.addEventListener('click', (e) => {
    if (e.target?.closest?.('.card-menu-btn')) return;
    open();
  });
  card.addEventListener('keydown', (e) => {
    if (e.target?.closest?.('.card-menu-btn')) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  });
  return card;
}

function buildVideoListRow(v, revMeta, isReviewedView = false) {
  const res = classifyResolution(v.width, v.height);
  const stackKey = v._stackKey || v.id;
  const versions = getEntryVersions(revMeta || v);
  const isStack = versions.length > 1;
  const activeVer = versions.find((item) => item.id === v.id) || versions[versions.length - 1];
  const isTrashed = Boolean(v.trashed || revMeta?.trashed);
  const commentTotal = isStack
    ? Number(revMeta?.totalCommentCount ?? v.totalCommentCount ?? revMeta?.commentCount ?? 0)
    : Number(revMeta?.commentCount ?? v.commentCount ?? 0);
  const showMenuBtn = isReviewedView || Boolean(revMeta);

  const row = document.createElement('div');
  row.className = `video-list-row${isTrashed ? ' is-trashed' : ''}`;
  row.dataset.cardId = stackKey;
  row.innerHTML = `
    ${
      v.thumbnailLink
        ? `<img class="list-thumb" src="${esc(v.thumbnailLink)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
        : `<div class="list-thumb mono" style="display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:10px;">MP4</div>`
    }
    <div style="min-width:0;display:flex;align-items:center;gap:7px;">
      ${isStack ? `<span class="thumb-chip version-chip" style="flex-shrink:0;">V${activeVer?.versionNum || versions.length}</span>` : ''}
      ${isTrashed ? `<span class="thumb-chip trash-chip" style="flex-shrink:0;">TRASH</span>` : ''}
      <div class="video-card-title">${esc(v.name)}</div>
    </div>
    <span class="spec-pill ${res.tier === 'uhd' ? 'uhd' : res.tier === 'fhd' ? 'fhd' : ''}">${esc(res.label)}</span>
    <span class="mono" style="font-size:11px;color:var(--text-secondary);">${esc(formatDurationShort(v.durationMs, true))}</span>
    <span class="mono" style="font-size:11px;color:var(--text-tertiary);">${esc(formatBytes(v.size))}</span>
    <span style="font-size:11px;color:var(--text-tertiary);">${esc(formatRelativeTime(isTrashed ? v.trashedAt || v.updatedAt : v.modifiedTime || v.updatedAt))}</span>
    <span class="mono" style="font-size:11px;color:var(--text-secondary);text-align:right;">${commentTotal ? `💬 ${commentTotal}` : '—'}</span>
    <div style="display:flex;justify-content:flex-end;">
      ${
        showMenuBtn
          ? `<button type="button" class="card-menu-btn" data-menu-key="${esc(stackKey)}" title="Session options" aria-label="Session options for ${esc(v.name)}" aria-haspopup="menu">
               <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
             </button>`
          : ''
      }
    </div>
  `;

  const menuBtn = row.querySelector('.card-menu-btn');
  menuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCardActionMenu(menuBtn, stackKey, isTrashed);
  });

  if (isReviewedView) {
    attachVersionDragAndDrop(row, stackKey, versions.length, isTrashed);
  }

  row.addEventListener('click', (e) => {
    if (e.target?.closest?.('.card-menu-btn')) return;
    if (isTrashed) {
      if (menuBtn) toggleCardActionMenu(menuBtn, stackKey, true);
      return;
    }
    openReviewedAsset(v);
  });
  return row;
}

/* ==========================================================================
   FLOATING 3-DOT CARD ACTION MENU PORTAL
   ========================================================================== */

export function closeCardActionMenu() {
  const menu = document.getElementById('cardActionMenu');
  if (menu) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
  }
  if (openMenuAnchorBtn) {
    openMenuAnchorBtn.classList.remove('open');
    openMenuAnchorBtn = null;
  }
  openMenuStackKey = null;
}

function toggleCardActionMenu(anchorBtn, stackKey, isTrashed) {
  if (openMenuStackKey === stackKey && openMenuAnchorBtn === anchorBtn) {
    closeCardActionMenu();
    return;
  }
  closeCardActionMenu();

  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  const menu = document.getElementById('cardActionMenu');
  if (!entry || !menu) return;

  openMenuAnchorBtn = anchorBtn;
  openMenuStackKey = stackKey;
  anchorBtn.classList.add('open');

  const versions = getEntryVersions(entry);
  const addBtn = ({ icon, label, sub = '', cls = '', onClick }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `dropdown-item${cls ? ` ${cls}` : ''}`;
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${icon}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}`;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeCardActionMenu();
      onClick();
    });
    menu.appendChild(b);
  };
  const addSep = () => {
    const d = document.createElement('div');
    d.className = 'dropdown-sep';
    menu.appendChild(d);
  };

  if (isTrashed) {
    const lbl = document.createElement('div');
    lbl.className = 'dropdown-label';
    lbl.textContent = 'Trashed Session';
    menu.appendChild(lbl);

    addBtn({
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>`,
      label: 'Restore Session',
      cls: 'restore',
      onClick: () => handleRestoreSession(stackKey),
    });

    addSep();

    addBtn({
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`,
      label: 'Delete Permanently',
      cls: 'danger',
      onClick: () => handlePermanentDelete(stackKey),
    });
  } else {
    addBtn({
      icon: `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
      label: 'Open Review',
      onClick: () => openReviewedAsset(entry),
    });

    addBtn({
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
      label: `Add New Version (V${versions.length + 1})…`,
      sub: 'DROP',
      onClick: () => openVersionModal(stackKey),
    });

    if (versions.length > 1) {
      addSep();
      const lbl = document.createElement('div');
      lbl.className = 'dropdown-label';
      lbl.textContent = `Switch Version (${versions.length})`;
      menu.appendChild(lbl);

      for (const ver of [...versions].reverse()) {
        const isCur = ver.id === entry.id;
        addBtn({
          icon: `<svg viewBox="0 0 24 24" fill="none" stroke="${isCur ? 'var(--accent-hover)' : 'currentColor'}" stroke-width="2"><circle cx="12" cy="12" r="${isCur ? '4' : '2.5'}" fill="${isCur ? 'var(--accent-hover)' : 'none'}"/></svg>`,
          label: `V${ver.versionNum} · ${ver.name}`,
          sub: isCur ? 'ACTIVE' : ver.commentCount ? `${ver.commentCount}💬` : '',
          onClick: () => {
            setActiveStackVersion(stackKey, ver.id);
            refreshLibrary();
            showToast(`Active card switched to V${ver.versionNum}: ${ver.name}`, 'info', 2200);
          },
        });
      }

      addBtn({
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="12" height="11" rx="2"/><rect x="9" y="9" width="12" height="11" rx="2"/></svg>`,
        label: 'Manage / Unstack…',
        onClick: () => openVersionModal(stackKey),
      });
    }

    if (entry.source === 'drive') {
      addSep();
      addBtn({
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
        label: 'Copy Direct Link',
        onClick: async () => {
          const u = new URL(getCanonicalAppUrl());
          u.searchParams.set('fileId', entry.id);
          try {
            await navigator.clipboard.writeText(u.toString());
            showToast('Copied DriveFrame review link.', 'success', 2200);
          } catch {
            prompt('Copy link:', u.toString());
          }
        },
      });
    }

    addSep();

    addBtn({
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`,
      label: 'Delete (Move to Trash)',
      cls: 'danger',
      onClick: () => handleTrashSession(stackKey),
    });
  }

  // Position smartly near anchor button and clamp inside viewport
  menu.classList.remove('hidden');
  const rect = anchorBtn.getBoundingClientRect();
  const mw = menu.offsetWidth || 224;
  const mh = menu.offsetHeight || 160;
  let left = rect.right - mw;
  if (left < 10) left = Math.max(10, rect.left);
  if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;

  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 10) {
    top = Math.max(10, rect.top - mh - 6);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function handleTrashSession(stackKey) {
  const entry = trashReviewedSession(stackKey);
  if (!entry) return;
  if (isSignedIn()) {
    for (const ver of getEntryVersions(entry)) {
      if (ver.driveReviewFileId) setDriveFileTrashed(ver.driveReviewFileId, true);
    }
  }
  refreshLibrary();
  showToast(
    `Moved "${entry.name}" to Reviewed Trash (Drive video untouched).`,
    'warn',
    5200,
    {
      label: 'Undo / Restore',
      onClick: () => handleRestoreSession(stackKey),
    }
  );
}

function handleRestoreSession(stackKey) {
  const entry = restoreReviewedSession(stackKey);
  if (!entry) return;
  if (isSignedIn()) {
    for (const ver of getEntryVersions(entry)) {
      if (ver.driveReviewFileId) setDriveFileTrashed(ver.driveReviewFileId, false);
    }
  }
  refreshLibrary();
  showToast(`Restored "${entry.name}" with all comments & versions!`, 'success', 3200);
}

function handlePermanentDelete(stackKey) {
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!entry) return;
  const verCount = getEntryVersions(entry).length;
  const ok = confirm(
    `Permanently delete review session "${entry.name}"${verCount > 1 ? ` (${verCount} stacked versions)` : ''}?\n\nSaved DriveFrame comments & drawings will be removed. Your original Google Drive video file will NOT be deleted.`
  );
  if (!ok) return;
  const removed = permanentlyDeleteReviewedSession(stackKey);
  if (isSignedIn() && removed?.versions) {
    for (const ver of removed.versions) {
      if (ver.driveReviewFileId) setDriveFileTrashed(ver.driveReviewFileId, true);
    }
  }
  refreshLibrary();
  showToast(`Permanently deleted "${entry.name}" from Reviewed.`, 'info', 2800);
}

/* ==========================================================================
   ADD / MANAGE VERSION STACK MODAL (UPLOAD TO DRIVE, LOCAL DROP, DRIVE LINK)
   ========================================================================== */

export function openVersionModalForAsset(assetId) {
  const stack = getStackForAsset(assetId);
  if (stack) {
    openVersionModal(stack.key);
    return;
  }
  showToast('Leave a note or open from Reviewed to manage version stacks for this asset.', 'info', 3000);
}

export function openVersionModal(stackKey, preloadedFile = null) {
  const modal = document.getElementById('versionModal');
  const idx = loadReviewIndex();
  const entry = idx[stackKey];
  if (!modal || !entry) return;

  activeVersionStackKey = stackKey;
  pendingVersionFile = null;
  if (activeUploadAbort) {
    activeUploadAbort.abort();
    activeUploadAbort = null;
  }

  const versions = getEntryVersions(entry);
  const heading = document.getElementById('versionModalHeading');
  if (heading) heading.textContent = `Versions · ${entry.name}`;

  const noteInp = document.getElementById('versionNoteInput');
  if (noteInp) noteInp.value = '';
  const linkInp = document.getElementById('versionDriveLinkInput');
  if (linkInp) linkInp.value = '';
  const copyChk = document.getElementById('versionCopyOpenChk');
  if (copyChk) copyChk.checked = false;

  const dropTitle = document.getElementById('versionDropTitle');
  if (dropTitle) dropTitle.textContent = `Drag & drop V${versions.length + 1} video here`;

  setPendingVersionFile(preloadedFile);
  renderVersionStackList();
  modal.classList.remove('hidden');
}

function closeVersionModal() {
  if (activeUploadAbort) {
    activeUploadAbort.abort();
    activeUploadAbort = null;
  }
  pendingVersionFile = null;
  activeVersionStackKey = null;
  document.getElementById('versionModal')?.classList.add('hidden');
}

function setPendingVersionFile(file) {
  pendingVersionFile = file || null;
  const box = document.getElementById('versionPendingBox');
  const nameEl = document.getElementById('versionPendingName');
  const metaEl = document.getElementById('versionPendingMeta');
  const uploadBtn = document.getElementById('versionUploadDriveBtn');
  const localBtn = document.getElementById('versionLinkLocalBtn');
  const cancelBtn = document.getElementById('versionCancelUploadBtn');
  const progWrap = document.getElementById('versionUploadProgressWrap');
  const progFill = document.getElementById('versionUploadProgressFill');

  if (!box) return;
  if (!file) {
    box.classList.add('hidden');
    if (progWrap) {
      progWrap.classList.add('hidden');
      progWrap.style.display = 'none';
    }
    return;
  }

  box.classList.remove('hidden');
  if (nameEl) nameEl.textContent = file.name;
  if (metaEl) metaEl.textContent = `${formatBytes(file.size)} · ${file.type || 'video/mp4'}`;
  if (progWrap) {
    progWrap.classList.add('hidden');
    progWrap.style.display = 'none';
  }
  if (progFill) progFill.style.width = '0%';
  if (cancelBtn) cancelBtn.classList.add('hidden');

  const signedIn = isSignedIn();
  if (uploadBtn) {
    uploadBtn.disabled = false;
    uploadBtn.classList.toggle('hidden', !signedIn);
    const idx = loadReviewIndex();
    const nextV = getEntryVersions(idx[activeVersionStackKey]).length + 1;
    uploadBtn.textContent = `Upload to Drive & Stack as V${nextV}`;
  }
  if (localBtn) {
    localBtn.disabled = false;
    const idx = loadReviewIndex();
    const nextV = getEntryVersions(idx[activeVersionStackKey]).length + 1;
    localBtn.textContent = signedIn ? `Link Local Only (Instant)` : `Add as Local V${nextV} (Instant)`;
  }
}

function renderVersionStackList() {
  const listEl = document.getElementById('versionStackList');
  const countEl = document.getElementById('versionHistoryCount');
  if (!listEl || !activeVersionStackKey) return;

  const idx = loadReviewIndex();
  const entry = idx[activeVersionStackKey];
  if (!entry) return;
  const versions = getEntryVersions(entry);
  if (countEl) countEl.textContent = `${versions.length} version${versions.length === 1 ? '' : 's'}`;

  listEl.innerHTML = '';
  for (const ver of [...versions].reverse()) {
    const isActive = ver.id === entry.id;
    const row = document.createElement('div');
    row.className = `version-stack-row${isActive ? ' active' : ''}`;
    row.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="thumb-chip version-chip" style="font-size:9.5px;">V${ver.versionNum}</span>
          <span style="font-size:12px;font-weight:600;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(ver.name)}">${esc(ver.name)}</span>
          ${isActive ? `<span class="spec-pill synced" style="height:18px;font-size:9.5px;padding:0 5px;">Active</span>` : ''}
        </div>
        <div class="mono" style="font-size:10px;color:var(--text-tertiary);margin-top:3px;">
          ${esc(formatBytes(ver.size))} · ${ver.commentCount || 0} comment${ver.commentCount === 1 ? '' : 's'} · ${esc(formatRelativeTime(ver.addedAt))}${ver.note ? ` · “${esc(ver.note)}”` : ''}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
        <button type="button" class="btn btn-secondary btn-sm" data-open-ver="${esc(ver.id)}" style="height:24px;padding:0 8px;font-size:10.5px;">Open</button>
        ${
          versions.length > 1
            ? `<button type="button" class="btn btn-ghost btn-sm" data-unstack-ver="${esc(ver.id)}" style="height:24px;padding:0 7px;font-size:10.5px;color:var(--text-tertiary);" title="Separate into its own card">Unstack</button>`
            : ''
        }
      </div>
    `;

    row.querySelector('[data-open-ver]')?.addEventListener('click', () => {
      setActiveStackVersion(activeVersionStackKey, ver.id);
      closeVersionModal();
      refreshLibrary();
      openReviewedAsset(ver);
    });

    row.querySelector('[data-unstack-ver]')?.addEventListener('click', () => {
      const res = unstackVersionFromStack(activeVersionStackKey, ver.id);
      if (res) {
        activeVersionStackKey = res.remainingKey;
        renderVersionStackList();
        renderReviewVersionSelect();
        refreshLibrary();
        showToast(`Separated "${ver.name}" into its own card.`, 'info', 2500);
      }
    });

    listEl.appendChild(row);
  }
}

async function stackDriveFileById(stackKey, fileId, { note = '', copyOpenComments = false } = {}) {
  try {
    let assetMeta = null;
    if (isSignedIn() || state.localBridgeAvailable) {
      showToast('Fetching video metadata from Google Drive…', 'info', 1800);
      assetMeta = await getDriveFileMetadata(fileId);
    } else {
      assetMeta = {
        id: fileId,
        name: `Drive Video (${fileId.slice(0, 8)}…)`,
        source: 'drive',
        mimeType: 'video/mp4',
        size: 0,
        width: 0,
        height: 0,
        durationMs: 0,
        webViewLink: `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`,
      };
    }
    const res = addVersionToStack(stackKey, assetMeta, { note, copyOpenComments });
    if (!res) return null;
    activeVersionStackKey = res.key;
    renderVersionStackList();
    renderReviewVersionSelect();
    refreshLibrary();
    showToast(`Added "${assetMeta.name}" as V${res.versionNum}!`, 'success', 3400);
    return res;
  } catch (err) {
    showToast(`Could not stack Drive video: ${err.message}`, 'error', 4200);
    return null;
  }
}

function initVersionModal() {
  const modal = document.getElementById('versionModal');
  const dropzone = document.getElementById('versionDropzone');
  const fileInput = document.getElementById('versionFileInput');

  document.getElementById('closeVersionModalBtn')?.addEventListener('click', closeVersionModal);
  document.getElementById('versionModalDoneBtn')?.addEventListener('click', closeVersionModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeVersionModal();
  });

  dropzone?.addEventListener('click', () => fileInput?.click());
  dropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput?.click();
    }
  });

  dropzone?.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.add('over');
  });
  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.add('over');
  });
  dropzone?.addEventListener('dragleave', (e) => {
    e.stopPropagation();
    dropzone.classList.remove('over');
  });
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.remove('over');
    const file = [...(e.dataTransfer?.files || [])].find(isVideoFile);
    if (file) {
      setPendingVersionFile(file);
    } else {
      showToast('Drop a video file (.mp4, .mov, .webm, .mkv, .m4v).', 'warn');
    }
  });

  fileInput?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && isVideoFile(file)) setPendingVersionFile(file);
    else if (file) showToast('Choose a video file (.mp4, .mov, .webm, .mkv, .m4v).', 'warn');
  });

  document.getElementById('versionClearFileBtn')?.addEventListener('click', () => setPendingVersionFile(null));

  document.getElementById('versionLinkLocalBtn')?.addEventListener('click', () => {
    if (!pendingVersionFile || !activeVersionStackKey) return;
    const f = pendingVersionFile;
    const note = (document.getElementById('versionNoteInput')?.value || '').trim();
    const copyOpenComments = Boolean(document.getElementById('versionCopyOpenChk')?.checked);
    const localId = `local_${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}_${f.size}`;
    const newAsset = {
      id: localId,
      name: f.name,
      source: 'local',
      mimeType: f.type || 'video/mp4',
      size: f.size,
      width: 0,
      height: 0,
      durationMs: 0,
      localFile: f,
    };
    const res = addVersionToStack(activeVersionStackKey, newAsset, { note, copyOpenComments });
    if (res) {
      activeVersionStackKey = res.key;
      setPendingVersionFile(null);
      renderVersionStackList();
      renderReviewVersionSelect();
      refreshLibrary();
      showToast(`Stacked "${f.name}" as V${res.versionNum} (local instant)!`, 'success', 3400);
      if (state.view === 'review') {
        openReviewedAsset(newAsset, state.currentTime);
        closeVersionModal();
      }
    }
  });

  document.getElementById('versionUploadDriveBtn')?.addEventListener('click', async () => {
    if (!pendingVersionFile || !activeVersionStackKey || !isSignedIn()) return;
    const f = pendingVersionFile;
    const note = (document.getElementById('versionNoteInput')?.value || '').trim();
    const copyOpenComments = Boolean(document.getElementById('versionCopyOpenChk')?.checked);
    const idx = loadReviewIndex();
    const parentFolderId = idx[activeVersionStackKey]?.parents?.[0] || null;

    const uploadBtn = document.getElementById('versionUploadDriveBtn');
    const localBtn = document.getElementById('versionLinkLocalBtn');
    const cancelBtn = document.getElementById('versionCancelUploadBtn');
    const progWrap = document.getElementById('versionUploadProgressWrap');
    const progFill = document.getElementById('versionUploadProgressFill');
    const progLabel = document.getElementById('versionUploadProgressLabel');

    activeUploadAbort = new AbortController();
    if (uploadBtn) uploadBtn.disabled = true;
    if (localBtn) localBtn.disabled = true;
    cancelBtn?.classList.remove('hidden');
    if (progWrap) {
      progWrap.classList.remove('hidden');
      progWrap.style.display = 'flex';
    }

    try {
      const uploadedAsset = await uploadVideoVersionToDrive(f, {
        parentFolderId,
        signal: activeUploadAbort.signal,
        onProgress: ({ loaded, total, pct, speed }) => {
          if (progFill) progFill.style.width = `${pct.toFixed(1)}%`;
          if (progLabel) {
            progLabel.textContent = `Uploading to Google Drive: ${formatBytes(loaded)} / ${formatBytes(total)} (${pct.toFixed(0)}% · ${formatBytes(speed)}/s)`;
          }
        },
      });
      const res = addVersionToStack(activeVersionStackKey, uploadedAsset, { note, copyOpenComments });
      if (res) {
        activeVersionStackKey = res.key;
        setPendingVersionFile(null);
        renderVersionStackList();
        renderReviewVersionSelect();
        refreshLibrary();
        showToast(`Uploaded & stacked "${uploadedAsset.name}" as V${res.versionNum} in Google Drive!`, 'success', 4200);
        if (state.view === 'review') {
          openReviewedAsset(uploadedAsset, state.currentTime);
          closeVersionModal();
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        showToast('Version upload cancelled.', 'info', 2200);
      } else {
        showToast(`Upload failed: ${err.message}`, 'error', 4800);
      }
      if (uploadBtn) uploadBtn.disabled = false;
      if (localBtn) localBtn.disabled = false;
      cancelBtn?.classList.add('hidden');
    } finally {
      activeUploadAbort = null;
    }
  });

  document.getElementById('versionCancelUploadBtn')?.addEventListener('click', () => {
    activeUploadAbort?.abort();
  });

  document.getElementById('versionDriveLinkForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeVersionStackKey) return;
    const inp = document.getElementById('versionDriveLinkInput');
    const id = parseDriveFileId(inp?.value || '');
    if (!id) {
      showToast('Paste a valid Google Drive video URL or File ID.', 'warn');
      return;
    }
    const note = (document.getElementById('versionNoteInput')?.value || '').trim();
    const copyOpenComments = Boolean(document.getElementById('versionCopyOpenChk')?.checked);
    const btn = document.getElementById('versionStackDriveBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await stackDriveFileById(activeVersionStackKey, id, { note, copyOpenComments });
      if (res && inp) inp.value = '';
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

/* ==========================================================================
   REVIEW STUDIO TOPBAR VERSION STACK SELECTOR (V1 / V2 / + ADD VERSION)
   ========================================================================== */

export function renderReviewVersionSelect() {
  const sel = document.getElementById('reviewVersionSelect');
  if (!sel) return;
  if (!state.asset || state.guestMode) {
    sel.classList.add('hidden');
    return;
  }

  const stack = getStackForAsset(state.asset.id);
  if (!stack || stack.versions.length < 1) {
    sel.classList.add('hidden');
    return;
  }

  // Show compact pill as soon as this asset is in a Reviewed stack (even V1 -> quick "+ Add V2…", or clean multi-version switch)
  if (stack.versions.length === 1) {
    sel.classList.add('hidden');
    return;
  }

  sel.innerHTML = '';
  for (const ver of [...stack.versions].reverse()) {
    const opt = document.createElement('option');
    opt.value = ver.id;
    const isLatest = ver.versionNum === stack.versions.length;
    opt.textContent = `V${ver.versionNum}${isLatest ? ' (latest)' : ''} · ${ver.name.slice(0, 22)}${ver.name.length > 22 ? '…' : ''}`;
    sel.appendChild(opt);
  }
  const addOpt = document.createElement('option');
  addOpt.value = '__add__';
  addOpt.textContent = `+ Add Version (V${stack.versions.length + 1})…`;
  sel.appendChild(addOpt);

  sel.value = state.asset.id;
  sel.classList.remove('hidden');
}
