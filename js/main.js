/**
 * DriveFrame Entry Point — Routing (?state=, ?fileId=, ?share=1, ?st=, ?rid=, ?ry=, #snap=, ?demo=),
 * Zero-Login Guest Public Review Mode, Drag & Drop Local Files & Pro NLE Keyboard Shortcuts.
 */

import {
  state,
  on,
  emit,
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
  signOutGoogle,
} from './driveApi.js';
import {
  initStreamEngine,
  syncTokenToServiceWorker,
  getStreamProfile,
  setStreamProfile,
  getStreamStats,
  clearStreamCache,
  STREAM_PROFILES,
} from './streamEngine.js';
import {
  initAnnotations,
  setTool,
  undoStroke,
  redoStroke,
  deleteSelectedShape,
  syncOverlayGeometry,
  releaseOverlayCanvases,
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
  refreshStreamProfileUi,
  clearStageIdle,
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
  clearLibraryListCache,
} from './library.js';
import { initExporter } from './exporter.js';
import { initSetupModal, openSetupModal } from './setupModal.js';
import { formatBytes } from './timecode.js';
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

const isSimpleAuth = Boolean(window.DRIVEFRAME_SIMPLE_AUTH);
const companionCache = new Map();
let closeAllPopoversFn = () => {};

function formatAuthGateError(err) {
  const raw = String(err?.message || err || '').trim();
  const low = raw.toLowerCase();
  if (raw === 'NO_CLIENT_ID') {
    return 'Google Sign-In is not configured for this link yet.';
  }
  if (low.includes('popup_closed') || low.includes('cancelled') || low.includes('canceled') || low.includes('user_cancel')) {
    return 'The Google sign-in window was closed before finishing. Try again whenever you’re ready.';
  }
  if (low.includes('popup_failed_to_open') || low.includes('popup_blocked') || low.includes('blocked')) {
    return 'Your browser blocked the Google sign-in popup. Allow popups for this site and click Continue with Google again.';
  }
  if (low.includes('access_denied')) {
    return 'Google access was denied. Approve Google Drive access to list your videos — if this app is in Testing mode, ask the owner to add your Gmail as a Test user.';
  }
  if (low.includes('org_internal')) {
    return 'This Google app is restricted to accounts inside the owner’s organization.';
  }
  return raw || 'Could not sign in with Google. Please try again.';
}

function setAuthGateNotice(message = '') {
  const el = document.getElementById('authGateNotice');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('hidden', !message);
}

function setAuthGateError(message = '') {
  const el = document.getElementById('authGateError');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('hidden', !message);
}

function shouldShowAuthGate() {
  return isSimpleAuth && !isSignedIn() && !state.localBridgeAvailable;
}

function switchView(viewName) {
  const effective = viewName === 'library' && shouldShowAuthGate() ? 'auth' : viewName;
  state.view = effective;
  closeCardActionMenu();
  closeAllPopoversFn();
  document.getElementById('authGateView')?.classList.toggle('hidden', effective !== 'auth');
  document.getElementById('libraryView')?.classList.toggle('hidden', effective !== 'library');
  document.getElementById('reviewView')?.classList.toggle('hidden', effective !== 'review');
  if (effective === 'review') {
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

  // Probe sibling 1080p / 720p / Proxy renditions for larger Drive files (cached per session to avoid extra API calls)
  if (asset.source === 'drive' && isSignedIn() && asset.parents?.length && (Number(asset.size) || 0) >= 8 * 1024 * 1024) {
    if (companionCache.has(asset.id)) {
      const cached = companionCache.get(asset.id);
      if (cached.length) {
        state.companionRenditions = cached;
        renderQualitySelector();
      }
    } else {
      findCompanionRenditions(asset).then((companions) => {
        if (companionCache.size >= 30) {
          const oldest = companionCache.keys().next().value;
          if (oldest !== undefined) companionCache.delete(oldest);
        }
        companionCache.set(asset.id, companions || []);
        if (state.asset?.id !== asset.id || !companions.length) return;
        state.companionRenditions = companions;
        renderQualitySelector();
        showToast(
          `Linked ${companions[0].label} rendition — switch anytime from the quality menu.`,
          'info',
          3200
        );
      });
    }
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
    if (isSimpleAuth) {
      setAuthGateError('');
      setAuthGateNotice('Sign in with your Google account to open this Google Drive video.');
      switchView('auth');
      return;
    }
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

function initStudioPopovers() {
  const GUIDE_SHORT = {
    none: '',
    thirds: 'Thirds',
    safe: 'Safe',
    crop_9_16: '9:16',
    crop_4_5: '4:5',
    crop_1_1: '1:1',
    crosshair: 'Cross',
  };

  const pairs = [
    { btn: 'reviewMoreMenuBtn', pop: 'reviewMoreDropdown' },
    { btn: 'viewportViewMenuBtn', pop: 'viewportViewPopover' },
    { btn: 'shapesMenuBtn', pop: 'shapesPopover' },
    { btn: 'inkStyleBtn', pop: 'inkStylePopover' },
    { btn: 'playerOptsBtn', pop: 'playerOptsPopover' },
  ];

  const resPop = document.getElementById('resourcePopover');
  let activeResAnchor = null;

  const closeAll = (exceptPopId = null) => {
    for (const { btn, pop } of pairs) {
      if (pop === exceptPopId) continue;
      document.getElementById(pop)?.classList.add('hidden');
      document.getElementById(btn)?.setAttribute('aria-expanded', 'false');
    }
    if (exceptPopId !== 'resourcePopover' && resPop) {
      resPop.classList.add('hidden');
      activeResAnchor?.setAttribute('aria-expanded', 'false');
      activeResAnchor = null;
    }
    if (exceptPopId !== 'exportDropdown') {
      document.getElementById('exportDropdown')?.classList.add('hidden');
      document.getElementById('exportMenuBtn')?.setAttribute('aria-expanded', 'false');
    }
  };
  closeAllPopoversFn = () => closeAll(null);

  for (const { btn: btnId, pop: popId } of pairs) {
    const btn = document.getElementById(btnId);
    const pop = document.getElementById(popId);
    if (!btn || !pop) continue;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = pop.classList.contains('hidden');
      closeAll(willOpen ? popId : null);
      pop.classList.toggle('hidden', !willOpen);
      btn.setAttribute('aria-expanded', String(willOpen));
      if (willOpen) clearStageIdle();
    });
  }

  // Close menus cleanly when choosing an action inside them
  document.querySelectorAll('#reviewMoreDropdown .dropdown-item').forEach((item) => {
    if (item.id === 'reviewResourceBtn') return;
    item.addEventListener('click', () => closeAll(null));
  });
  document.querySelectorAll('#shapesPopover [data-tool]').forEach((item) => {
    item.addEventListener('click', () => closeAll(null));
  });
  document.querySelectorAll('#inkStylePopover .swatch-btn').forEach((item) => {
    item.addEventListener('click', () => closeAll(null));
  });

  // Sync compact View trigger button label ("Fit", "200%", "Fit · Thirds")
  const syncViewLabel = () => {
    const lbl = document.getElementById('viewportViewBtnLabel');
    const btn = document.getElementById('viewportViewMenuBtn');
    const zoomStr = state.zoom === 'fit' ? 'Fit' : `${Math.round(Number(state.zoom) * 100)}%`;
    const gStr = GUIDE_SHORT[state.guides] || '';
    if (lbl) lbl.textContent = gStr ? `${zoomStr} · ${gStr}` : zoomStr;
    btn?.classList.toggle('has-active', state.zoom !== 'fit' || Boolean(gStr));
  };
  on('view:changed', syncViewLabel);
  on('guides:changed', syncViewLabel);
  on('tool:changed', () => clearStageIdle());
  syncViewLabel();

  // Stream & Memory Saver floating popover (shared between Library & Review Studio triggers)
  const syncResourceUi = async () => {
    const cur = getStreamProfile();
    const meta = STREAM_PROFILES[cur];
    document.querySelectorAll('#resourcePopover [data-stream-profile]').forEach((el) => {
      const active = el.dataset.streamProfile === cur;
      el.classList.toggle('active', active);
      el.setAttribute('aria-checked', String(active));
    });
    const modeSub = document.getElementById('playerOptsProfileLabel');
    if (modeSub) modeSub.textContent = meta.shortLabel;

    const usageEl = document.getElementById('resCacheUsageVal');
    const capEl = document.getElementById('resCacheCapVal');
    const barFill = document.getElementById('resCacheBarFill');
    if (capEl) capEl.textContent = meta.maxBytes > 0 ? meta.capLabel : 'Pass-through';

    const stats = state.swReady ? await getStreamStats().catch(() => null) : null;
    const used = Number(stats?.cachedBytes) || 0;
    if (usageEl) {
      usageEl.textContent = used > 0 ? formatBytes(used) : '0 MB';
    }
    if (barFill) {
      const pct = meta.maxBytes > 0 ? Math.min(100, (used / meta.maxBytes) * 100) : 0;
      barFill.style.width = `${pct.toFixed(1)}%`;
    }
  };

  const openResourcePopover = (anchorEl) => {
    if (!resPop || !anchorEl) return;
    const isSameOpen = !resPop.classList.contains('hidden') && activeResAnchor === anchorEl;
    if (isSameOpen) {
      closeAll(null);
      return;
    }
    closeAll('resourcePopover');
    activeResAnchor = anchorEl;
    anchorEl.setAttribute('aria-expanded', 'true');
    resPop.classList.remove('hidden');

    const rect = anchorEl.getBoundingClientRect();
    const popW = Math.min(316, window.innerWidth - 20);
    resPop.style.width = `${popW}px`;
    const popH = resPop.offsetHeight || 280;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
    const preferTop = rect.bottom + popH + 12 > window.innerHeight && rect.top - popH - 10 > 8;
    const top = preferTop ? rect.top - popH - 8 : rect.bottom + 8;
    resPop.style.left = `${left}px`;
    resPop.style.top = `${top}px`;
    clearStageIdle();
    syncResourceUi();
  };

  ['swStatusPill', 'reviewStreamPill', 'hudBufferChip'].forEach((id) => {
    const el = document.getElementById(id);
    el?.addEventListener('click', (e) => {
      e.stopPropagation();
      openResourcePopover(el);
    });
  });
  document.getElementById('reviewResourceBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = document.getElementById('reviewMoreMenuBtn') || e.currentTarget;
    openResourcePopover(anchor);
  });
  document.getElementById('playerOptsResourceBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = document.getElementById('playerOptsBtn') || e.currentTarget;
    openResourcePopover(anchor);
  });

  document.querySelectorAll('#resourcePopover [data-stream-profile]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.streamProfile;
      const applied = await setStreamProfile(next);
      const meta = STREAM_PROFILES[applied];
      refreshStreamProfileUi();
      await syncResourceUi();
      showToast(`Stream mode set to ${meta.label} (${meta.capLabel}).`, 'success', 2400);
    });
  });

  document.getElementById('resClearCacheBtn')?.addEventListener('click', async () => {
    const before = state.swReady ? await getStreamStats().catch(() => null) : null;
    const freed = Number(before?.cachedBytes) || 0;
    await clearStreamCache(null).catch(() => {});
    clearLibraryListCache();
    companionCache.clear();
    await syncResourceUi();
    showToast(
      freed > 0
        ? `Cleared ${formatBytes(freed)} from stream & library memory.`
        : 'Cleared cached stream & library metadata.',
      'success',
      2400
    );
  });

  // Collapsible search input inside the Comments sidebar header
  const searchToggle = document.getElementById('toggleCommentSearchBtn');
  const searchRow = document.getElementById('commentSearchRow');
  const searchInput = document.getElementById('commentSearchInput');
  searchToggle?.addEventListener('click', () => {
    const open = searchRow?.classList.toggle('is-open');
    searchToggle.classList.toggle('active', Boolean(open));
    if (open) {
      searchInput?.focus();
    } else if (searchInput && searchInput.value) {
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input'));
    }
  });

  // Dismiss popovers on outside click, resize, or Escape
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (
      target?.closest?.(
        '.studio-popover, .dropdown-menu, #reviewMoreMenuBtn, #viewportViewMenuBtn, #shapesMenuBtn, #inkStyleBtn, #playerOptsBtn, #swStatusPill, #reviewStreamPill, #hudBufferChip, #exportMenuBtn'
      )
    ) {
      return;
    }
    closeAll(null);
  });
  window.addEventListener('resize', () => closeAll(null));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAll(null);
  });

  on('stream:profileChanged', () => {
    const meta = STREAM_PROFILES[getStreamProfile()];
    const modeSub = document.getElementById('playerOptsProfileLabel');
    if (modeSub) modeSub.textContent = meta.shortLabel;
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
  if (isSimpleAuth) {
    // Keep OAuth consent minimal on the direct-login link (skip Drive Marketplace install scope)
    state.includeInstallScope = false;
  } else {
    const savedScopePref = localStorage.getItem(STORAGE_KEYS.includeInstallScope);
    if (savedScopePref !== null) state.includeInstallScope = savedScopePref === '1';
  }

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
  initStudioPopovers();
  initDragAndDrop();
  initGlobalShortcuts();

  // Direct "Continue with Google" portal controls (present only on login.html)
  const authGoogleBtn = document.getElementById('authGateGoogleBtn');
  const authGoogleIcon = document.getElementById('authGateGoogleIcon');
  const authSpinner = document.getElementById('authGateSpinner');
  const authBtnLabel = document.getElementById('authGateBtnLabel');

  const setAuthBusy = (busy) => {
    if (!authGoogleBtn) return;
    authGoogleBtn.disabled = busy;
    authGoogleIcon?.classList.toggle('hidden', busy);
    authSpinner?.classList.toggle('hidden', !busy);
    if (authBtnLabel) authBtnLabel.textContent = busy ? 'Signing in…' : 'Continue with Google';
  };

  authGoogleBtn?.addEventListener('click', async () => {
    setAuthGateError('');
    setAuthBusy(true);
    try {
      await signInGoogle({ prompt: 'select_account' });
      await syncTokenToServiceWorker();
      setAuthGateNotice('');
      showToast(`Signed in as ${state.user?.email || state.user?.name || 'Google Drive'}`, 'success');
      emit('drive:connected');
    } catch (err) {
      setAuthGateError(formatAuthGateError(err));
    } finally {
      setAuthBusy(false);
    }
  });

  document.getElementById('authGateLocalBtn')?.addEventListener('click', () => {
    document.getElementById('localFileInput')?.click();
  });

  document.getElementById('simpleSignOutBtn')?.addEventListener('click', async () => {
    stopPlayback({ clearCache: true });
    releaseOverlayCanvases();
    stopLiveSync();
    await clearStreamCache(null).catch(() => {});
    clearLibraryListCache();
    companionCache.clear();
    state.pendingDriveOpen = null;
    state.guestMode = false;
    state.guestSession = null;
    state.companionRenditions = [];
    state.activeStreamFileId = null;
    state.asset = null;
    state.videos = [];
    state.folders = [];
    setAuthGateError('');
    setAuthGateNotice('');
    signOutGoogle();
    switchView('auth');
    showToast('Signed out. Choose any Google account to sign back in.', 'info', 3000);
  });

  document.getElementById('backToLibraryBtn')?.addEventListener('click', () => {
    stopPlayback({ clearCache: true });
    releaseOverlayCanvases();
    stopLiveSync();
    state.guestMode = false;
    state.guestSession = null;
    state.companionRenditions = [];
    state.activeStreamFileId = null;
    state.asset = null;
    updateGuestChromeUi();
    switchView('library');
    if (state.view === 'library') {
      refreshLibrary();
    }
  });

  document.getElementById('guestSignInBtn')?.addEventListener('click', async () => {
    if (!state.clientId) {
      if (isSimpleAuth) {
        showToast('Google Sign-In is not configured for this link.', 'warn', 3500);
      } else {
        openSetupModal('connect');
      }
      return;
    }
    const curFile = state.asset?.id;
    const curRk = state.asset?.resourceKey || null;
    const curRid = state.guestSession?.reviewId || null;
    const curT = state.currentTime || 0;
    try {
      await signInGoogle({ prompt: isSimpleAuth ? 'select_account' : '' });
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
    clearLibraryListCache();
    companionCache.clear();
    await syncTokenToServiceWorker();
    updateAccountCard();
    if (!isSignedIn() && !state.localBridgeAvailable && !state.guestMode) {
      document.getElementById('sharedDrivesSection')?.classList.add('hidden');
      if (isSimpleAuth && state.asset?.source !== 'local') {
        stopPlayback({ clearCache: true });
        releaseOverlayCanvases();
        stopLiveSync();
        switchView('auth');
      } else if (!isSimpleAuth) {
        refreshLibrary();
      }
    }
  });

  on('drive:connected', async () => {
    if (state.pendingDriveOpen) {
      loadSharedDrivesSidebar();
      const p = state.pendingDriveOpen;
      await openDriveFileById(p.fileId, p.resourceKey, p.initialTime, p);
    } else if (state.guestMode && state.asset?.id) {
      loadSharedDrivesSidebar();
      await openDriveFileById(state.asset.id, state.asset.resourceKey, state.currentTime, {
        reviewId: state.guestSession?.reviewId || null,
      });
    } else if (state.view === 'auth') {
      state.librarySource = 'all';
      state.folderStack = [];
      document.querySelectorAll('.library-nav .nav-item[data-source]').forEach((b) => {
        b.classList.toggle('active', b.dataset.source === 'all');
      });
      switchView('library');
      await Promise.all([loadSharedDrivesSidebar(), refreshLibrary(false, { force: true })]);
    } else if (state.view === 'library') {
      await Promise.all([loadSharedDrivesSidebar(), refreshLibrary()]);
    } else {
      await loadSharedDrivesSidebar();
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
    if (state.view === 'library') {
      await refreshLibrary();
    }
  }
}

bootstrap();
