/**
 * DriveFrame Entry Point — Routing (?state=, ?fileId=, ?demo=, ?client_id=),
 * Drag & Drop Local Video Support, and Pro NLE Keyboard Shortcuts.
 */

import { state, on, loadSavedClientId, saveClientId, STORAGE_KEYS, showToast } from './state.js';
import {
  detectLocalBridge,
  getDriveFileMetadata,
  isSignedIn,
  restoreSessionToken,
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
import { initComments, loadReviewForAsset, jumpRelativeComment } from './comments.js';
import {
  initLibrary,
  refreshLibrary,
  loadSharedDrivesSidebar,
  updateAccountCard,
} from './library.js';
import { initExporter } from './exporter.js';
import { initSetupModal, openSetupModal } from './setupModal.js';
import { DEMO_ASSETS } from './demoData.js';

function switchView(viewName) {
  state.view = viewName;
  document.getElementById('libraryView')?.classList.toggle('hidden', viewName !== 'library');
  document.getElementById('reviewView')?.classList.toggle('hidden', viewName !== 'review');
  if (viewName === 'review') {
    requestAnimationFrame(() => syncOverlayGeometry());
  }
}

async function openAsset(asset, initialTime = 0) {
  state.asset = asset;
  switchView('review');
  await Promise.all([
    loadAssetIntoPlayer(asset, null, initialTime),
    loadReviewForAsset(asset),
  ]);
}

async function openDriveFileById(fileId, resourceKey = null, initialTime = 0) {
  if (!isSignedIn() && !state.localBridgeAvailable) {
    state.pendingDriveOpen = { fileId, resourceKey, initialTime };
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
    await openAsset(asset, initialTime);
  } catch (err) {
    showToast(`Could not open Drive file: ${err.message}`, 'error', 5200);
  }
}

function openLocalVideoFile(file) {
  // Deterministic local ID so re-opening the same filename+size restores your annotations!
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
 * Parse incoming URL parameters including Google Drive's official UI Integration `state` JSON:
 *   ?state={"ids":["FILE_ID"],"action":"open","resourceKeys":{"FILE_ID":"KEY"},"userId":"..."}
 * as well as direct links:
 *   ?fileId=FILE_ID&t=12.5&rk=KEY&client_id=...
 *   ?demo=demo_nordic_cut_4k&t=1.5
 */
function parseLaunchParams() {
  const params = new URLSearchParams(location.search);

  const incomingCid = params.get('client_id');
  if (incomingCid && incomingCid.includes('.apps.googleusercontent.com')) {
    saveClientId(incomingCid);
    // Clean client_id out of address bar noise? Keep cleanly stored
  }

  const initialTime = Math.max(0, parseFloat(params.get('t') || '0') || 0);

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

  // 2. Direct ?fileId= or ?id= share link
  const fileId = params.get('fileId') || params.get('id');
  if (fileId) {
    const rk = params.get('rk') || params.get('resourcekey') || null;
    if (rk) state.resourceKeys[fileId] = rk;
    return { type: 'drive', fileId, resourceKey: rk, initialTime };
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

  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    overlay?.classList.remove('hidden');
  });

  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });

  window.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay?.classList.add('hidden');
  });

  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay?.classList.add('hidden');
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
      document.getElementById('shortcutsModal')?.classList.add('hidden');
      document.getElementById('exportDropdown')?.classList.add('hidden');
      if (state.view === 'review' && !isTyping && state.tool !== 'cursor') {
        setTool('cursor');
      }
      return;
    }

    if (state.view !== 'review' || isTyping) return;

    // Undo / Redo drawing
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
  const savedScopePref = localStorage.getItem(STORAGE_KEYS.includeInstallScope);
  if (savedScopePref !== null) state.includeInstallScope = savedScopePref === '1';

  const launch = parseLaunchParams();

  // Fix sidebar tooltip keybinding label for clarity
  const tb = document.getElementById('toggleSidebarBtn');
  if (tb) tb.title = 'Toggle Feedback Panel (\\)';
  const eb = document.getElementById('toolEllipse');
  if (eb) eb.title = 'Circle / Ellipse — Hold Shift for circle (G)';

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
  initLibrary({
    onOpenAsset: (asset, initialTime) => openAsset(asset, initialTime),
    onOpenDriveFileId: (id) => openDriveFileById(id),
    onOpenLocalFile: (file) => openLocalVideoFile(file),
  });
  initDragAndDrop();
  initGlobalShortcuts();

  document.getElementById('backToLibraryBtn')?.addEventListener('click', () => {
    stopPlayback();
    state.asset = null;
    switchView('library');
    refreshLibrary();
  });

  document.getElementById('toggleSidebarBtn')?.addEventListener('click', toggleSidebar);
  document.getElementById('reviewSetupBtn')?.addEventListener('click', () => openSetupModal('connect'));

  on('auth:changed', async () => {
    await syncTokenToServiceWorker();
    updateAccountCard();
    if (!isSignedIn() && !state.localBridgeAvailable) {
      document.getElementById('sharedDrivesSection')?.classList.add('hidden');
      refreshLibrary();
    }
  });

  on('drive:connected', async () => {
    await loadSharedDrivesSidebar();
    if (state.pendingDriveOpen) {
      const { fileId, resourceKey, initialTime } = state.pendingDriveOpen;
      await openDriveFileById(fileId, resourceKey, initialTime);
    } else if (state.view === 'library') {
      await refreshLibrary();
    }
  });

  // Start Service Worker & check optional local bridge + restore session token in parallel
  await Promise.all([
    initStreamEngine(),
    detectLocalBridge(),
    restoreSessionToken(),
  ]);

  if (isSignedIn() || state.localBridgeAvailable) {
    await syncTokenToServiceWorker();
    await loadSharedDrivesSidebar();
  }

  // Handle incoming launch URL (?state=, ?fileId=, ?demo=)
  if (launch?.type === 'drive') {
    await openDriveFileById(launch.fileId, launch.resourceKey, launch.initialTime);
  } else if (launch?.type === 'demo') {
    await openAsset(launch.asset, launch.initialTime);
  } else {
    switchView('library');
    await refreshLibrary();
  }
}

bootstrap();
