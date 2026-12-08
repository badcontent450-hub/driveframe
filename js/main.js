/**
 * DriveFrame Entry Point — Routing (?state=, ?fileId=, ?share=1, ?st=, ?rid=, ?ry=, #snap=, ?demo=),
 * Zero-Login Guest Public Review Mode, Drag & Drop Local Files & Pro NLE Keyboard Shortcuts.
 */

import {
  state,
  on,
  loadSavedClientId,
  saveClientId,
  loadSavedApiKey,
  loadSavedRelayUrl,
  STORAGE_KEYS,
  showToast,
} from './state.js';
import {
  detectLocalBridge,
  getDriveFileMetadata,
  findCompanionRenditions,
  isSignedIn,
  restoreSessionToken,
  signInGoogle,
} from './driveApi.js';
import { initStreamEngine, syncTokenToServiceWorker } from './streamEngine.js';
import {
  initAnnotations,
  setTool,
  undoStroke,
  redoStroke,
  deleteSelectedShape,
  syncOverlayGeometry,
} from './annotations.js';
import {
  initPlayer,
  loadAssetIntoPlayer,
  renderQualitySelector,
  stopPlayback,
  togglePlay,
  pause,
  stepFrames,
  shuttle,
  setInPoint,
  setOutPoint,
  toggleLoop,
  setZoom,
  updateTimecodeUi,
} from './player.js';
import {
  initComments,
  loadReviewForAsset,
  jumpRelativeComment,
  renderCommentsList,
  saveReviewNow,
} from './comments.js';
import {
  initLibrary,
  refreshLibrary,
  loadSharedDrivesSidebar,
  updateAccountCard,
  renderReviewVersionSelect,
  closeCardActionMenu,
} from './library.js';
import { initExporter } from './exporter.js';
import { initSetupModal, openSetupModal } from './setupModal.js';
import {
  initShareModal,
  stopLiveSync,
  buildRelayUrlFromDeployId,
  isValidGoogleApiKey,
  extractSnapshotFromHash,
  decodeReviewSnapshot,
  fetchPublicReviewViaRelay,
  mergeReviewComments,
} from './shareSync.js';
import { DEMO_ASSETS } from './demoData.js';

function switchView(viewName) {
  state.view = viewName;
  closeCardActionMenu();
  document.getElementById('libraryView')?.classList.toggle('hidden', viewName !== 'library');
  document.getElementById('reviewView')?.classList.toggle('hidden', viewName !== 'review');
  if (viewName === 'review') {
    requestAnimationFrame(() => syncOverlayGeometry());
  }
}

function updateGuestChromeUi() {
  const isGuest = Boolean(state.guestMode);
  document.getElementById('guestSignInBtn')?.classList.toggle('hidden', !isGuest);
  document.getElementById('reviewSetupBtn')?.classList.toggle('hidden', isGuest);
  document.getElementById('expPushDriveCommentsBtn')?.classList.toggle('hidden', isGuest);
  if (isGuest) {
    document.getElementById('reviewVersionSelect')?.classList.add('hidden');
  }
}

async function openAsset(asset, initialTime = 0, reviewOpts = {}) {
  state.guestMode = false;
  state.guestSession = null;
  state.companionRenditions = [];
  state.activeStreamFileId = asset.id;
  state.asset = asset;
  updateGuestChromeUi();
  renderReviewVersionSelect();
  switchView('review');

  const tasks = [
    loadAssetIntoPlayer(asset, null, initialTime, { clearCache: true }),
    loadReviewForAsset(asset, reviewOpts),
  ];

  // Probe sibling 1080p / 720p / Proxy renditions in the same Drive folder without blocking start
  if (asset.source === 'drive' && isSignedIn() && asset.parents?.length) {
    findCompanionRenditions(asset).then((companions) => {
      if (state.asset?.id !== asset.id || !companions.length) return;
      state.companionRenditions = companions;
      renderQualitySelector();
      showToast(
        `Linked ${companions[0].label} rendition — switch anytime in the top-right quality menu.`,
        'info',
        3600
      );
    });
  }

  await Promise.all(tasks);
  renderReviewVersionSelect();
}

/**
 * Open a shared public review link WITHOUT requiring Google sign-in or an account.
 * Loads video via Turbo direct streaming when a restricted read-only Browser API key is
 * configured (with automatic fallback to Drive's public preview embed), and loads ALL
 * existing comments, replies, tags & vector drawings from the Google Apps Script Live Relay
 * (or embedded compressed #snap= snapshot fallback).
 */
async function openGuestSharedReview(launch) {
  const { fileId, reviewId, shareToken, relayDeployId, apiKey, resourceKey, initialTime, snapshotRaw } = launch;

  const relayUrl =
    window.DRIVEFRAME_TEST_RELAY ||
    (relayDeployId ? buildRelayUrlFromDeployId(relayDeployId) : '') ||
    state.shareRelayUrl ||
    '';

  const effectiveApiKey =
    (apiKey && isValidGoogleApiKey(apiKey) ? apiKey.trim() : '') ||
    state.apiKey ||
    (window.DRIVEFRAME_CONFIG?.googleApiKey || '').trim();

  let snapshotReview = null;
  if (snapshotRaw) {
    snapshotReview = await decodeReviewSnapshot(snapshotRaw);
  }

  let liveReview = null;
  let resolvedReviewId = reviewId || '';
  let relayError = null;
  const canUseRelay = Boolean(relayUrl && shareToken);

  if (canUseRelay) {
    try {
      const resp = await fetchPublicReviewViaRelay({
        relayUrl,
        fileId,
        reviewId: resolvedReviewId,
        shareToken,
      });
      if (resp?.review) {
        liveReview = resp.review;
        if (resp.reviewId) resolvedReviewId = resp.reviewId;
      }
    } catch (err) {
      relayError = err?.message || 'Could not reach live comment relay';
      console.warn('[GuestRelay]', err);
    }
  }

  const loadedReview = liveReview || snapshotReview;
  const mode = liveReview ? 'relay' : 'snapshot';

  const asset = {
    id: fileId,
    name: loadedReview?.fileName || 'Shared Video Review',
    source: 'drive',
    mimeType: loadedReview?.mimeType || 'video/mp4',
    size: Number(loadedReview?.size) || 0,
    width: Number(loadedReview?.width) || 0,
    height: Number(loadedReview?.height) || 0,
    durationMs: loadedReview?.duration ? Math.round(Number(loadedReview.duration) * 1000) : 0,
    fps: Number(loadedReview?.fps) || 24,
    resourceKey: resourceKey || null,
    webViewLink: `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`,
  };

  state.guestMode = true;
  state.companionRenditions = Array.isArray(loadedReview?.companions) ? loadedReview.companions : [];
  state.activeStreamFileId = fileId;
  state.guestSession = {
    fileId,
    reviewId: resolvedReviewId,
    shareToken: shareToken || '',
    relayUrl: liveReview ? relayUrl : '',
    apiKey: effectiveApiKey,
    resourceKey: resourceKey || null,
    allowPublicComments: loadedReview ? loadedReview.allowPublicComments !== false : true,
    mode,
    hasLocalDrafts: false,
  };
  state.asset = asset;
  updateGuestChromeUi();
  switchView('review');

  if (effectiveApiKey) {
    await syncTokenToServiceWorker();
  }

  const forcedMode = new URLSearchParams(location.search).get('mode');
  const startMode =
    forcedMode === 'proxy'
      ? 'proxy'
      : effectiveApiKey
      ? 'direct'
      : 'public-direct';
  await Promise.all([
    loadAssetIntoPlayer(asset, startMode, initialTime, { clearCache: true }),
    loadReviewForAsset(asset, {
      preferredReviewId: resolvedReviewId,
      preloadedGuestReview: loadedReview,
    }),
  ]);

  if (relayError && snapshotReview) {
    showToast(`Live sync unavailable (${relayError}) — showing embedded snapshot.`, 'warn', 4500);
  } else if (relayError && !snapshotReview) {
    showToast(relayError, 'warn', 5200);
  } else if (!loadedReview && !canUseRelay) {
    showToast(
      'Viewing public video. Ask the owner to re-copy the link via the Share button to include comments.',
      'info',
      4800
    );
  }
}

async function openDriveFileById(
  fileId,
  resourceKey = null,
  initialTime = 0,
  { reviewId = null, shareToken = null, relayDeployId = null, apiKey = '', isShareLink = false, snapshotRaw = null } = {}
) {
  // Zero-login guest path when recipient opens a shared link without signing in!
  if (!isSignedIn() && !state.localBridgeAvailable) {
    if (isShareLink || shareToken || reviewId || snapshotRaw) {
      await openGuestSharedReview({
        fileId,
        reviewId,
        shareToken,
        relayDeployId,
        apiKey,
        resourceKey,
        initialTime,
        snapshotRaw,
      });
      return;
    }

    state.pendingDriveOpen = { fileId, resourceKey, initialTime, reviewId, shareToken, relayDeployId, apiKey, snapshotRaw };
    switchView('library');
    refreshLibrary();
    openSetupModal('connect');
    showToast('Sign in to Google Drive to stream this video in original quality.', 'info', 4200);
    return;
  }

  try {
    showToast('Loading file metadata from Google Drive…', 'info', 1800);
    const asset = await getDriveFileMetadata(fileId, resourceKey);
    state.pendingDriveOpen = null;
    await openAsset(asset, initialTime, { preferredReviewId: reviewId });

    // If an owner opens a guest's snapshot reply link (#snap=...), merge any new guest comments directly into Drive!
    if (snapshotRaw) {
      const snap = await decodeReviewSnapshot(snapshotRaw);
      if (snap?.fileId === fileId && Array.isArray(snap.comments) && snap.comments.length) {
        const { merged, newFromOthers } = mergeReviewComments(state.comments, snap.comments, new Set(), false);
        if (newFromOthers.length > 0) {
          state.comments = merged;
          renderCommentsList();
          await saveReviewNow(false);
          showToast(
            `Merged ${newFromOthers.length} new comment${newFromOthers.length === 1 ? '' : 's'} from shared reply link into Google Drive!`,
            'success',
            4500
          );
        }
      }
    }
  } catch (err) {
    // If signed-in user lacks direct Drive API access but has a public share link, gracefully open guest view
    if (isShareLink || shareToken || snapshotRaw) {
      await openGuestSharedReview({
        fileId,
        reviewId,
        shareToken,
        relayDeployId,
        apiKey,
        resourceKey,
        initialTime,
        snapshotRaw,
      });
      return;
    }
    showToast(`Could not open Drive file: ${err.message}`, 'error', 5200);
  }
}

function openLocalVideoFile(file) {
  const localId = `local_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}_${file.size}`;
  const asset = {
    id: localId,
    name: file.name,
    source: 'local',
    mimeType: file.type || 'video/mp4',
    size: file.size,
    modifiedTime: new Date(file.lastModified || Date.now()).toISOString(),
    width: 0,
    height: 0,
    durationMs: 0,
    localFile: file,
  };
  openAsset(asset, 0);
}

/**
 * Parse incoming URL parameters including:
 *   - Google Drive UI Integration: ?state={"ids":["FILE_ID"],"action":"open","resourceKeys":{...}}
 *   - Public Share Link:           ?fileId=FILE_ID&rid=REV_ID&st=TOKEN&ry=DEPLOY_ID&share=1&t=12.5#snap=...
 *   - Direct Link:                 ?fileId=FILE_ID&t=12.5&rk=KEY
 *   - Demo Showcase:               ?demo=demo_nordic_cut_4k&t=1.5
 */
function parseLaunchParams() {
  const params = new URLSearchParams(location.search);

  const incomingCid = params.get('client_id');
  if (incomingCid && incomingCid.includes('.apps.googleusercontent.com')) {
    saveClientId(incomingCid);
  }

  const initialTime = Math.max(0, parseFloat(params.get('t') || '0') || 0);
  const snapshotRaw = extractSnapshotFromHash(location.hash);

  // 1. Official Google Drive "Open with" ?state= parameter
  const stateParam = params.get('state');
  if (stateParam) {
    try {
      const parsed = JSON.parse(stateParam);
      if (parsed.resourceKeys && typeof parsed.resourceKeys === 'object') {
        state.resourceKeys = { ...state.resourceKeys, ...parsed.resourceKeys };
      }
      let firstId = null;
      if (Array.isArray(parsed.ids) && parsed.ids.length > 0) {
        firstId = String(parsed.ids[0]);
      } else if (typeof parsed.ids === 'string' && parsed.ids.trim()) {
        firstId = parsed.ids.split(',')[0].trim();
      }
      if (firstId) {
        return {
          type: 'drive',
          fileId: firstId,
          resourceKey: state.resourceKeys[firstId] || null,
          initialTime,
          fromDriveOpenWith: true,
        };
      }
    } catch (err) {
      console.warn('Could not parse Drive ?state= param:', err);
    }
  }

  // 2. Direct ?fileId= or ?id= (supports zero-login public share links!)
  const fileId = params.get('fileId') || params.get('id');
  if (fileId) {
    const rk = params.get('rk') || params.get('resourcekey') || null;
    if (rk) state.resourceKeys[fileId] = rk;
    const reviewId = params.get('rid') || params.get('reviewId') || null;
    const shareToken = params.get('st') || null;
    const relayDeployId = params.get('ry') || null;
    const rawAk = params.get('ak') || '';
    const apiKey = isValidGoogleApiKey(rawAk) ? rawAk.trim() : '';
    const isShareLink =
      params.get('share') === '1' || Boolean(shareToken || reviewId || snapshotRaw || relayDeployId);

    return {
      type: 'drive',
      fileId,
      resourceKey: rk,
      initialTime,
      reviewId,
      shareToken,
      relayDeployId,
      apiKey,
      isShareLink,
      snapshotRaw,
    };
  }

  // 3. Demo link ?demo=
  const demoId = params.get('demo');
  if (demoId) {
    const match = DEMO_ASSETS.find((d) => d.id === demoId) || DEMO_ASSETS[0];
    return { type: 'demo', asset: match, initialTime: initialTime || (demoId === 'demo_nordic_cut_4k' ? 1.5 : 0) };
  }

  return null;
}

function initDragAndDrop() {
  const overlay = document.getElementById('dropOverlay');
  let dragDepth = 0;

  const isLocalDropTarget = (ev) => {
    const versionModal = document.getElementById('versionModal');
    if (versionModal && !versionModal.classList.contains('hidden')) return true;
    if (state.view === 'library' && state.librarySource === 'reviewed' && state.reviewedTab === 'active') {
      return Boolean(ev.target?.closest?.('[data-version-drop]'));
    }
    return false;
  };

  const isExternalFileDrag = (ev) => {
    const types = [...(ev.dataTransfer?.types || [])];
    return types.includes('Files') && !types.includes('application/x-driveframe-card');
  };

  window.addEventListener('dragenter', (e) => {
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    if (isLocalDropTarget(e)) {
      overlay?.classList.add('hidden');
      return;
    }
    // Keep Reviewed grid cards accessible so editors can drop files directly onto any card as V2!
    if (state.view === 'library' && state.librarySource === 'reviewed' && state.reviewedTab === 'active') {
      overlay?.classList.add('hidden');
      return;
    }
    overlay?.classList.remove('hidden');
  });

  window.addEventListener('dragover', (e) => {
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    if (isLocalDropTarget(e) || (state.view === 'library' && state.librarySource === 'reviewed' && state.reviewedTab === 'active')) {
      overlay?.classList.add('hidden');
    }
  });

  window.addEventListener('dragleave', (e) => {
    if (!isExternalFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay?.classList.add('hidden');
  });

  window.addEventListener('drop', (e) => {
    if (!isExternalFileDrag(e)) return;
    dragDepth = 0;
    overlay?.classList.add('hidden');
    if (isLocalDropTarget(e)) return; // Handled directly by the card or #versionModal!
    e.preventDefault();
    const file = [...(e.dataTransfer?.files || [])].find(
      (f) => f.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|mts|m2ts)$/i.test(f.name)
    );
    if (file) {
      openLocalVideoFile(file);
    } else if (e.dataTransfer?.files?.length) {
      showToast('Drop a video file (.mp4, .mov, .webm, .mkv, .m4v).', 'warn');
    }
  });
}

function initGlobalShortcuts() {
  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;

    if (e.key === 'Escape') {
      document.getElementById('setupModal')?.classList.add('hidden');
      document.getElementById('shareModal')?.classList.add('hidden');
      document.getElementById('versionModal')?.classList.add('hidden');
      document.getElementById('shortcutsModal')?.classList.add('hidden');
      document.getElementById('exportDropdown')?.classList.add('hidden');
      closeCardActionMenu();
      if (state.view === 'review' && !isTyping && state.tool !== 'cursor') {
        setTool('cursor');
      }
      return;
    }

    if (state.view !== 'review' || isTyping) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redoStroke();
      else undoStroke();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redoStroke();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const k = e.key.toLowerCase();
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (k === 'k') {
      e.preventDefault();
      shuttle(0);
    } else if (k === 'l') {
      e.preventDefault();
      shuttle(1);
    } else if (k === 'j') {
      e.preventDefault();
      shuttle(-1);
    } else if (e.key === 'ArrowLeft' || e.key === ',') {
      e.preventDefault();
      stepFrames(e.shiftKey ? -10 : -1);
    } else if (e.key === 'ArrowRight' || e.key === '.') {
      e.preventDefault();
      stepFrames(e.shiftKey ? 10 : 1);
    } else if (k === 'i') {
      setInPoint();
    } else if (k === 'o') {
      setOutPoint();
    } else if (k === 'p') {
      toggleLoop();
    } else if (k === 'm') {
      document.getElementById('muteBtn')?.click();
    } else if (k === 'f') {
      document.getElementById('fullscreenBtn')?.click();
    } else if (k === 'c') {
      e.preventDefault();
      pause();
      state.composerLockedTime = state.currentTime;
      updateTimecodeUi();
      document.getElementById('composerInput')?.focus();
    } else if (e.key === '[') {
      jumpRelativeComment(-1);
    } else if (e.key === ']') {
      jumpRelativeComment(1);
    } else if (e.key === '\\') {
      toggleSidebar();
    } else if (k === 'v') {
      setTool('cursor');
    } else if (k === 'b') {
      setTool('pencil');
    } else if (k === 'h') {
      setTool('highlighter');
    } else if (k === 'a') {
      setTool('arrow');
    } else if (k === 'n') {
      setTool('line');
    } else if (k === 'g') {
      setTool('ellipse');
    } else if (k === 'r') {
      setTool('rect');
    } else if (k === 's') {
      setTool('spotlight');
    } else if (k === 'x') {
      setTool('pin');
    } else if (k === 't') {
      setTool('text');
    } else if (k === 'e') {
      setTool('eraser');
    } else if (e.key === '0') {
      setZoom('fit');
    } else if (e.key === '1') {
      setZoom(1);
    } else if (e.key === '2') {
      setZoom(2);
    } else if (e.key === '4') {
      setZoom(4);
    } else if (e.key === '?' || (e.shiftKey && e.key === '/')) {
      document.getElementById('shortcutsModal')?.classList.toggle('hidden');
    } else if (e.key === 'Backspace' || e.key === 'Delete') {
      if (deleteSelectedShape()) e.preventDefault();
    }
  });
}

function toggleSidebar() {
  state.sidebarOpen = !state.sidebarOpen;
  document.getElementById('reviewWorkspace')?.classList.toggle('sidebar-collapsed', !state.sidebarOpen);
  document.getElementById('toggleSidebarBtn')?.classList.toggle('active', state.sidebarOpen);
  requestAnimationFrame(() => syncOverlayGeometry());
}

async function bootstrap() {
  state.clientId = loadSavedClientId();
  state.apiKey = loadSavedApiKey();
  state.shareRelayUrl = loadSavedRelayUrl();
  const savedScopePref = localStorage.getItem(STORAGE_KEYS.includeInstallScope);
  if (savedScopePref !== null) state.includeInstallScope = savedScopePref === '1';

  const launch = parseLaunchParams();

  initPlayer();
  initAnnotations({
    onAutoPause: () => {
      if (!state.paused) pause();
      if (state.composerLockedTime == null) {
        state.composerLockedTime = state.currentTime;
        updateTimecodeUi();
      }
    },
    onStageClickPlayToggle: () => togglePlay(),
  });
  initComments();
  initExporter();
  initSetupModal();
  initShareModal();
  initLibrary({
    onOpenAsset: (asset, initialTime) => openAsset(asset, initialTime),
    onOpenDriveFileId: (id, rk, t) => openDriveFileById(id, rk || null, t || 0),
    onOpenLocalFile: (file) => openLocalVideoFile(file),
  });
  initDragAndDrop();
  initGlobalShortcuts();

  document.getElementById('backToLibraryBtn')?.addEventListener('click', () => {
    stopPlayback({ clearCache: true });
    stopLiveSync();
    state.guestMode = false;
    state.guestSession = null;
    state.companionRenditions = [];
    state.activeStreamFileId = null;
    state.asset = null;
    updateGuestChromeUi();
    switchView('library');
    refreshLibrary();
  });

  document.getElementById('guestSignInBtn')?.addEventListener('click', async () => {
    if (!state.clientId) {
      openSetupModal('connect');
      return;
    }
    const curFile = state.asset?.id;
    const curRk = state.asset?.resourceKey || null;
    const curRid = state.guestSession?.reviewId || null;
    const curT = state.currentTime || 0;
    try {
      await signInGoogle({ prompt: '' });
      await syncTokenToServiceWorker();
      if (curFile) {
        await openDriveFileById(curFile, curRk, curT, { reviewId: curRid });
      }
    } catch (err) {
      showToast(err.message || 'Sign-in cancelled — you can continue reviewing as Guest.', 'info', 3500);
    }
  });

  document.getElementById('toggleSidebarBtn')?.addEventListener('click', toggleSidebar);
  document.getElementById('reviewSetupBtn')?.addEventListener('click', () => openSetupModal('connect'));

  on('auth:changed', async () => {
    await syncTokenToServiceWorker();
    updateAccountCard();
    if (!isSignedIn() && !state.localBridgeAvailable && !state.guestMode) {
      document.getElementById('sharedDrivesSection')?.classList.add('hidden');
      refreshLibrary();
    }
  });

  on('drive:connected', async () => {
    await loadSharedDrivesSidebar();
    if (state.pendingDriveOpen) {
      const p = state.pendingDriveOpen;
      await openDriveFileById(p.fileId, p.resourceKey, p.initialTime, p);
    } else if (state.guestMode && state.asset?.id) {
      await openDriveFileById(state.asset.id, state.asset.resourceKey, state.currentTime, {
        reviewId: state.guestSession?.reviewId || null,
      });
    } else if (state.view === 'library') {
      await refreshLibrary();
    }
  });

  await Promise.all([
    initStreamEngine(),
    detectLocalBridge(),
    restoreSessionToken(),
  ]);

  if (isSignedIn() || state.localBridgeAvailable) {
    await syncTokenToServiceWorker();
    await loadSharedDrivesSidebar();
  }

  if (launch?.type === 'drive') {
    await openDriveFileById(launch.fileId, launch.resourceKey, launch.initialTime, launch);
  } else if (launch?.type === 'demo') {
    await openAsset(launch.asset, launch.initialTime);
  } else {
    switchView('library');
    await refreshLibrary();
  }
}

bootstrap();
