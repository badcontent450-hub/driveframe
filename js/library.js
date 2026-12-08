/**
 * Google Drive Video Library Vault — Browse My Drive, Folders, Shared Drives,
 * Recent, Starred, Reviewed, Demo Showcase & Local / Drive for Desktop files.
 */

import { state, emit, loadReviewIndex, showToast } from './state.js';
import {
  isSignedIn,
  listDriveItems,
  listSharedDrives,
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
import { openSetupModal } from './setupModal.js';

let searchDebounce = null;

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

  document.getElementById('libRefreshBtn')?.addEventListener('click', () => refreshLibrary());

  document.getElementById('libSearchInput')?.addEventListener('input', (e) => {
    state.librarySearch = e.target.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      if (isSignedIn() || state.localBridgeAvailable) refreshLibrary();
      else renderLibraryContent();
    }, 260);
  });

  document.getElementById('libResFilter')?.addEventListener('change', (e) => {
    state.libraryResFilter = e.target.value;
    renderLibraryContent();
  });

  document.getElementById('libSortSelect')?.addEventListener('change', (e) => {
    state.librarySort = e.target.value;
    if (isSignedIn() || state.localBridgeAvailable) refreshLibrary();
    else renderLibraryContent();
  });

  document.getElementById('viewGridBtn')?.addEventListener('click', () => setLibraryViewMode('grid'));
  document.getElementById('viewListBtn')?.addEventListener('click', () => setLibraryViewMode('list'));

  // Store callback reference for card clicks
  window.__dfOpenAsset = onOpenAsset;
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

  const reviewedCount = Object.keys(loadReviewIndex()).length;
  const rBadge = document.getElementById('badgeReviewedCount');
  if (rBadge) rBadge.textContent = String(reviewedCount);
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

export async function refreshLibrary(append = false) {
  updateAccountCard();

  if (state.librarySource === 'reviewed') {
    state.folders = [];
    state.nextPageToken = null;
    const idx = loadReviewIndex();
    state.videos = Object.values(idx).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    renderLibraryContent();
    return;
  }

  if (!isSignedIn() && !state.localBridgeAvailable) {
    state.folders = [];
    state.videos = [];
    state.nextPageToken = null;
    renderLibraryContent();
    return;
  }

  state.libraryLoading = true;
  if (!append) renderLibraryContent();

  try {
    const currentFolder = state.folderStack[state.folderStack.length - 1]?.id || 'root';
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
    all: 'All Google Drive Videos',
    recent: 'Recent Videos',
    mydrive: 'My Drive',
    shared: 'Shared with me',
    starred: 'Starred Videos',
    reviewed: 'Reviewed Videos',
  };

  if (!isSignedIn() && !state.localBridgeAvailable && state.librarySource !== 'reviewed') {
    el.innerHTML = `<span class="crumb-btn current">Interactive Demo Showcase</span><span class="spec-pill demo" style="margin-left:6px;">Connect Drive above for your files</span>`;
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
  let out = list.filter((v) => {
    if (q && !isSignedIn() && !state.localBridgeAvailable) {
      if (!v.name.toLowerCase().includes(q)) return false;
    }
    const longSide = Math.max(v.width || 0, v.height || 0);
    if (rf === '4k' && longSide < 3600) return false;
    if (rf === '1080p' && (longSide < 1800 || longSide >= 3600)) return false;
    if (rf === 'vertical' && !(v.height > v.width && v.width > 0)) return false;
    return true;
  });

  if (state.librarySort === 'name') {
    out.sort((a, b) => a.name.localeCompare(b.name));
  } else if (state.librarySort === 'size') {
    out.sort((a, b) => (b.size || 0) - (a.size || 0));
  } else {
    out.sort((a, b) => new Date(b.modifiedTime || b.updatedAt || 0) - new Date(a.modifiedTime || a.updatedAt || 0));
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
  const reviewIdx = loadReviewIndex();
  const sourceVideos =
    state.librarySource === 'reviewed'
      ? state.videos
      : connected
      ? state.videos
      : DEMO_ASSETS;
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

  // Videos section header
  const vTitle = document.createElement('div');
  vTitle.className = 'media-section-title';
  vTitle.textContent = connected
    ? `Videos (${videos.length}${state.nextPageToken ? '+' : ''})`
    : state.librarySource === 'reviewed'
    ? `Reviewed Assets (${videos.length})`
    : `Demo Showcase Cuts (${videos.length}) — Try Frame-by-Frame Drawing Right Now`;
  root.appendChild(vTitle);

  if (!videos.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
      <h3>No videos match this view</h3>
      <p>${
        state.libraryResFilter !== 'all'
          ? 'Note: Google Drive only populates pixel dimensions after processing a video. Switch filter to “All Resolutions” to view freshly uploaded files.'
          : 'Try another folder, clear search, paste a Drive link above, or drop a local video file onto this window.'
      }</p>
    `;
    root.appendChild(empty);
    return;
  }

  if (state.libraryViewMode === 'list') {
    const listWrap = document.createElement('div');
    listWrap.className = 'media-list';
    for (const v of videos) {
      listWrap.appendChild(buildVideoListRow(v, reviewIdx[v.id]));
    }
    root.appendChild(listWrap);
  } else {
    const grid = document.createElement('div');
    grid.className = 'media-grid';
    for (const v of videos) {
      grid.appendChild(buildVideoCard(v, reviewIdx[v.id]));
    }
    root.appendChild(grid);
  }

  if (state.nextPageToken && connected) {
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

function buildVideoCard(v, revMeta) {
  const res = classifyResolution(v.width, v.height);
  const card = document.createElement('article');
  card.className = 'video-card';
  card.tabIndex = 0;

  const statusColor =
    revMeta?.status === 'approved'
      ? 'var(--emerald-bright)'
      : revMeta?.status === 'changes_requested'
      ? 'var(--crimson-bright)'
      : revMeta?.status === 'in_progress'
      ? 'var(--accent-hover)'
      : null;

  card.innerHTML = `
    <div class="video-thumb-wrap">
      ${
        v.thumbnailLink
          ? `<img class="video-thumb" src="${esc(v.thumbnailLink)}" alt="${esc(v.name)}" loading="lazy" referrerpolicy="no-referrer" />`
          : `<div class="video-thumb-fallback">
               <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
               <span class="mono" style="font-size:10px;">${esc((v.mimeType || 'VIDEO').split('/')[1]?.toUpperCase() || 'MP4')}</span>
             </div>`
      }
      <div class="video-thumb-scrim"></div>
      <div class="thumb-top-left">
        <span class="thumb-chip ${res.tier === 'uhd' ? 'uhd' : res.tier === 'fhd' ? 'fhd' : ''}">${esc(res.label)}</span>
        ${v.isDemo ? `<span class="thumb-chip demo">DEMO</span>` : ''}
      </div>
      <div class="thumb-top-right">
        ${revMeta?.commentCount ? `<span class="thumb-chip">💬 ${revMeta.commentCount}</span>` : ''}
      </div>
      <span class="thumb-duration">${esc(formatDurationShort(v.durationMs, true))}</span>
      <div class="thumb-play-hover">
        <div class="thumb-play-circle">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" style="margin-left:2px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </div>
      </div>
    </div>
    <div class="video-card-body">
      <div class="video-card-title" title="${esc(v.name)}">${esc(v.name)}</div>
      <div class="video-card-meta">
        <div class="video-card-specs">
          ${statusColor ? `<span class="status-dot" style="background:${statusColor}"></span>` : ''}
          <span>${esc(formatBytes(v.size))}</span>
          ${res.dims ? `<span>· ${esc(res.dims)}</span>` : ''}
        </div>
        <span>${esc(formatRelativeTime(v.modifiedTime || v.updatedAt))}</span>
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

  const open = () => {
    if (v.source === 'local' && !v.localFile) {
      showToast('Re-drop that local file from disk to resume reviewing its saved annotations.', 'info', 3600);
      document.getElementById('localFileInput')?.click();
      return;
    }
    window.__dfOpenAsset?.(v, v.isDemo && v.id === 'demo_nordic_cut_4k' ? 1.5 : 0);
  };
  card.addEventListener('click', open);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  });
  return card;
}

function buildVideoListRow(v, revMeta) {
  const res = classifyResolution(v.width, v.height);
  const row = document.createElement('div');
  row.className = 'video-list-row';
  row.innerHTML = `
    ${
      v.thumbnailLink
        ? `<img class="list-thumb" src="${esc(v.thumbnailLink)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
        : `<div class="list-thumb" style="display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:10px;" class="mono">MP4</div>`
    }
    <div style="min-width:0;">
      <div class="video-card-title">${esc(v.name)}</div>
    </div>
    <span class="spec-pill ${res.tier === 'uhd' ? 'uhd' : res.tier === 'fhd' ? 'fhd' : ''}">${esc(res.label)}</span>
    <span class="mono" style="font-size:11px;color:var(--text-secondary);">${esc(formatDurationShort(v.durationMs, true))}</span>
    <span class="mono" style="font-size:11px;color:var(--text-tertiary);">${esc(formatBytes(v.size))}</span>
    <span style="font-size:11px;color:var(--text-tertiary);">${esc(formatRelativeTime(v.modifiedTime || v.updatedAt))}</span>
    <span class="mono" style="font-size:11px;color:var(--text-secondary);text-align:right;">${revMeta?.commentCount ? `💬 ${revMeta.commentCount}` : '—'}</span>
  `;
  row.addEventListener('click', () => {
    if (v.source === 'local' && !v.localFile) {
      document.getElementById('localFileInput')?.click();
      return;
    }
    window.__dfOpenAsset?.(v, 0);
  });
  return row;
}
