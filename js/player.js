/**
 * Frame-Accurate Video Player, Precision Timeline Scrubber, Zoom/Pan & J/K/L Shuttle
 */

import { state, emit, TAG_META, showToast } from './state.js';
import { formatTimecode, timeToFrame, frameToTime, classifyResolution, formatBytes } from './timecode.js';
import {
  buildDirectDriveUrl,
  fetchDriveFileAsBlob,
  createLocalFileUrl,
  getPublicDirectDriveUrl,
  getDriveProxyPreviewUrl,
  revokeActiveStream,
  clearStreamCache,
  getStreamStats,
} from './streamEngine.js';
import { syncOverlayGeometry, renderAnnotations, setTool } from './annotations.js';
import { DemoPlayer } from './demoData.js';

let videoEl = null;
let demoCanvas = null;
let proxyFrame = null;
let demoPlayer = null;
let transformLayer = null;
let stageEl = null;
let timelineZone = null;

let isScrubbing = false;
let reverseShuttleTimer = null;
let shuttleLevel = 0; // -4..+4 for J/K/L
let flashTimer = null;
let panDrag = null;
let rvfcId = null;
let activeLoadGen = 0;
let waitingTimer = null;
let bufferHudTimer = null;
let guestProbeTimer = null;
let proxyPulseTimer = null;
let lastBufSignature = '';
let lastStatsFetchAt = 0;
let cachedSwStats = null;
let guestDirectFallbackUsed = false;
let activeMediaLoaded = false;

export function getDemoPlayer() {
  return demoPlayer;
}

function getEffectiveApiKey() {
  return (state.guestSession?.apiKey || state.apiKey || window.DRIVEFRAME_CONFIG?.googleApiKey || '').trim();
}

function getActiveStreamInfo(asset = state.asset, mode = state.playbackMode) {
  if (!asset) return { file: null, isCompanion: false, label: '' };
  if (typeof mode === 'string' && mode.startsWith('companion:')) {
    const cid = mode.slice('companion:'.length);
    const comp = (state.companionRenditions || []).find((c) => c.id === cid);
    if (comp) {
      return {
        file: { ...comp, source: asset.source === 'bridge' ? 'bridge' : 'drive' },
        isCompanion: true,
        label: comp.label || 'Companion',
      };
    }
  }
  return { file: asset, isCompanion: false, label: 'Original' };
}

function findLighterCompanion() {
  const { file: cur } = getActiveStreamInfo();
  if (!cur || !state.companionRenditions?.length) return null;
  const curSize = Number(cur.size) || 0;
  const curH = Number(cur.height) || (videoEl?.videoHeight || 0);
  return (
    state.companionRenditions.find((c) => {
      if (c.id === cur.id) return false;
      if (curSize > 0 && c.size > 0 && c.size < curSize * 0.78) return true;
      if (curH > 0 && c.height > 0 && c.height < curH) return true;
      return false;
    }) || null
  );
}

function formatMbps(sizeBytes, durationSec) {
  const bytes = Number(sizeBytes) || 0;
  const sec = Number(durationSec) || 0;
  if (bytes <= 0 || sec <= 1) return '';
  const mbps = (bytes * 8) / (sec * 1_000_000);
  if (!Number.isFinite(mbps) || mbps <= 0) return '';
  return mbps >= 100 ? `${Math.round(mbps)} Mbps` : `${mbps.toFixed(1)} Mbps`;
}

function getActiveStreamPillSpec() {
  const { isCompanion, label } = getActiveStreamInfo();
  if (state.playbackMode === 'demo') return { text: 'Demo Reel (24fps)', cls: 'demo' };
  if (state.playbackMode === 'local') return { text: 'Original · Local Disk', cls: 'synced' };
  if (state.playbackMode === 'proxy') {
    return {
      text: state.guestMode ? 'Drive Embed · No Login' : 'Drive Adaptive Embed',
      cls: state.guestMode ? 'fhd' : '',
    };
  }
  if (state.playbackMode === 'public-direct') {
    return { text: 'Public Direct · No Login', cls: 'synced' };
  }
  if (state.playbackMode === 'blob') return { text: 'Original · Buffered RAM', cls: 'synced' };
  if (isCompanion) {
    const usesTurbo = !state.guestMode || Boolean(getEffectiveApiKey());
    return { text: `${label} · ${usesTurbo && state.swReady ? 'Turbo' : 'Direct'}`, cls: 'fhd' };
  }
  if (state.asset?.source === 'bridge') return { text: 'Original · Bridge 206', cls: 'synced' };
  if (state.guestMode) return { text: 'Direct Guest · Turbo', cls: 'synced' };
  return { text: state.swReady ? 'Original · Direct Turbo' : 'Original · Direct 206', cls: 'synced' };
}

function syncTransportModeUi() {
  const isProxy = state.playbackMode === 'proxy';
  const deck = document.getElementById('transportDeck');
  const hint = document.getElementById('proxyTransportHint');
  const tryBtn = document.getElementById('proxyTryDirectBtn');
  deck?.classList.toggle('proxy-embed-mode', isProxy);
  hint?.classList.toggle('hidden', !isProxy);
  if (tryBtn) {
    if (state.guestMode && guestDirectFallbackUsed && !getEffectiveApiKey()) {
      tryBtn.textContent = 'Sign in for Controls';
      tryBtn.title = 'Google Drive blocked anonymous direct stream for this file — sign in for full bottom Play/Pause & frame stepping';
    } else {
      tryBtn.textContent = 'Full Controls';
      tryBtn.title = 'Switch to native HTML5 player for full bottom Play/Pause, Spacebar & frame stepping';
    }
  }
}

function nudgeProxyPlayer() {
  if (state.tool !== 'cursor') {
    setTool('cursor');
  }
  if (proxyFrame) {
    proxyFrame.classList.remove('proxy-pulse');
    void proxyFrame.offsetWidth;
    proxyFrame.classList.add('proxy-pulse');
    clearTimeout(proxyPulseTimer);
    proxyPulseTimer = setTimeout(() => proxyFrame?.classList.remove('proxy-pulse'), 950);
  }
  flashHud('Click ▶ inside video player');
}

function clearGuestProbeTimer() {
  if (guestProbeTimer) {
    clearTimeout(guestProbeTimer);
    guestProbeTimer = null;
  }
}

function fallbackGuestToProxy(reasonToast = '') {
  if (!state.asset || state.playbackMode === 'proxy') return;
  clearGuestProbeTimer();
  guestDirectFallbackUsed = true;
  if (reasonToast) {
    showToast(reasonToast, 'info', 4400);
  }
  loadAssetIntoPlayer(state.asset, 'proxy', state.currentTime, { preserveLoop: true });
}

function hideBufferingPill() {
  clearTimeout(waitingTimer);
  waitingTimer = null;
  document.getElementById('vpBufferingPill')?.classList.add('hidden');
}

function scheduleBufferingPill() {
  clearTimeout(waitingTimer);
  waitingTimer = setTimeout(() => {
    if (!videoEl || videoEl.paused || state.playbackMode === 'local' || state.playbackMode === 'demo' || state.playbackMode === 'proxy') {
      return;
    }
    const pill = document.getElementById('vpBufferingPill');
    const txt = document.getElementById('vpBufferingText');
    const btn = document.getElementById('vpSwitchSmoothBtn');
    if (!pill || !txt) return;

    const { file, isCompanion, label } = getActiveStreamInfo();
    const dur = state.duration || (state.asset?.durationMs || 0) / 1000;
    const mbps = formatMbps(file?.size, dur);
    txt.textContent = isCompanion
      ? `Buffering ${label}${mbps ? ` (${mbps})` : ''}…`
      : `Buffering original${mbps ? ` (${mbps})` : ''}…`;

    const lighter = findLighterCompanion();
    if (btn && lighter) {
      const sizeStr = lighter.size ? ` · ${formatBytes(lighter.size)}` : '';
      btn.textContent = `Switch to ${lighter.label}${sizeStr}`;
      btn.dataset.companionId = lighter.id;
      btn.classList.remove('hidden');
    } else if (btn) {
      btn.classList.add('hidden');
    }
    pill.classList.remove('hidden');
  }, 380);
}

function startBufferHudTimer() {
  stopBufferHudTimer();
  bufferHudTimer = setInterval(() => {
    if (state.view === 'review' && videoEl && state.playbackMode !== 'demo' && state.playbackMode !== 'proxy') {
      updateBufferedBar();
    }
  }, 1200);
}

function stopBufferHudTimer() {
  if (bufferHudTimer) {
    clearInterval(bufferHudTimer);
    bufferHudTimer = null;
  }
}

/**
 * Rebuild #playbackModeSelect with Original quality + any auto-linked sibling
 * companion renditions (e.g. 1080p Smooth, 720p Fast) sharing the same review thread.
 */
export function renderQualitySelector() {
  const modeSelect = document.getElementById('playbackModeSelect');
  if (!modeSelect) return;

  const asset = state.asset;
  if (!asset || asset.source === 'demo' || asset.source === 'local') {
    modeSelect.classList.add('hidden');
    return;
  }

  const hasGuestKey = Boolean(getEffectiveApiKey());
  const dur = state.duration || (asset.durationMs || 0) / 1000;
  const primaryInfo = classifyResolution(asset.width || 0, asset.height || 0);
  const primaryTag =
    primaryInfo.label && primaryInfo.label !== 'SD' && primaryInfo.label !== 'VIDEO'
      ? `${primaryInfo.label} `
      : '';
  const primaryMbps = formatMbps(asset.size, dur);

  const opts = [];
  if (state.guestMode && !hasGuestKey) {
    opts.push({
      value: 'public-direct',
      label: `${primaryTag}Direct · Full Controls${primaryMbps ? ` (${primaryMbps})` : ''}`,
    });
  } else {
    opts.push({
      value: 'direct',
      label: `${primaryTag}Original · ${state.swReady ? 'Direct Turbo' : 'Direct'}${primaryMbps ? ` (${primaryMbps})` : ''}`,
    });
  }

  for (const c of state.companionRenditions || []) {
    const cMbps = formatMbps(c.size, (c.durationMs || 0) / 1000 || dur);
    const details = [c.size ? formatBytes(c.size) : '', cMbps].filter(Boolean).join(' · ');
    opts.push({
      value: `companion:${c.id}`,
      label: `${c.label || 'Alt Version'}${details ? ` (${details})` : ''}`,
    });
  }

  if (!state.guestMode) {
    const sizeNote = asset.size ? ` (${formatBytes(asset.size)})` : '';
    opts.push({ value: 'blob', label: `Original · Buffer in RAM${sizeNote}` });
  }
  opts.push({ value: 'proxy', label: 'Drive Adaptive (Preview)' });

  modeSelect.innerHTML = '';
  for (const o of opts) {
    const optEl = document.createElement('option');
    optEl.value = o.value;
    optEl.textContent = o.label;
    modeSelect.appendChild(optEl);
  }

  if (opts.some((o) => o.value === state.playbackMode)) {
    modeSelect.value = state.playbackMode;
  } else {
    modeSelect.value = state.guestMode && !hasGuestKey ? 'proxy' : 'direct';
  }
  modeSelect.classList.remove('hidden');
}

export function initPlayer() {
  videoEl = document.getElementById('videoEl');
  demoCanvas = document.getElementById('demoCanvas');
  proxyFrame = document.getElementById('proxyFrame');
  transformLayer = document.getElementById('viewportTransform');
  stageEl = document.getElementById('viewportStage');
  timelineZone = document.getElementById('timelineZone');

  demoPlayer = new DemoPlayer(
    demoCanvas,
    (t) => handleTimeTick(t),
    () => syncPlayPauseUi()
  );
  demoPlayer.onEnded = () => {
    if (state.loop) {
      seekTo(state.inPoint ?? 0);
      play();
    }
  };

  document.getElementById('vpSwitchSmoothBtn')?.addEventListener('click', (e) => {
    const cid = e.currentTarget?.dataset?.companionId;
    if (!cid || !state.asset) return;
    hideBufferingPill();
    const wasPlaying = !state.paused;
    loadAssetIntoPlayer(state.asset, `companion:${cid}`, state.currentTime, {
      autoPlay: wasPlaying,
      preserveLoop: true,
    });
    const comp = (state.companionRenditions || []).find((c) => c.id === cid);
    if (comp) {
      showToast(`Switched to ${comp.label} — all comments & drawings stay linked to the master.`, 'success', 3200);
    }
  });

  document.getElementById('proxyPlayHintBtn')?.addEventListener('click', () => {
    nudgeProxyPlayer();
  });

  document.getElementById('proxyTryDirectBtn')?.addEventListener('click', () => {
    if (!state.asset) return;
    if (state.guestMode && guestDirectFallbackUsed && !getEffectiveApiKey()) {
      document.getElementById('guestSignInBtn')?.click();
      return;
    }
    guestDirectFallbackUsed = false;
    const targetMode = state.guestMode && !getEffectiveApiKey() ? 'public-direct' : 'direct';
    loadAssetIntoPlayer(state.asset, targetMode, state.currentTime, { preserveLoop: true });
  });

  bindVideoEvents();
  bindTransportControls();
  bindTimelineEvents();
  bindZoomPanEvents();
}

function showStateOverlay({ title, sub = '', spinner = true, progress = null, actions = [] }) {
  const ov = document.getElementById('viewportStateOverlay');
  const sp = document.getElementById('vpSpinner');
  const tEl = document.getElementById('vpStateTitle');
  const sEl = document.getElementById('vpStateSub');
  const pWrap = document.getElementById('vpProgressWrap');
  const pFill = document.getElementById('vpProgressFill');
  const actEl = document.getElementById('vpStateActions');
  if (!ov) return;

  ov.classList.remove('hidden');
  sp.classList.toggle('hidden', !spinner);
  tEl.textContent = title;
  sEl.textContent = sub;

  if (progress !== null) {
    pWrap.classList.remove('hidden');
    pFill.style.width = `${Math.max(0, Math.min(100, progress))}%`;
  } else {
    pWrap.classList.add('hidden');
  }

  actEl.innerHTML = '';
  for (const a of actions) {
    const btn = document.createElement('button');
    btn.className = `btn ${a.cls || 'btn-secondary'} btn-sm`;
    btn.textContent = a.label;
    btn.addEventListener('click', a.onClick);
    actEl.appendChild(btn);
  }
}

export function hideStateOverlay() {
  document.getElementById('viewportStateOverlay')?.classList.add('hidden');
}

export function flashHud(text) {
  const el = document.getElementById('viewportFlash');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove('show'), 720);
}

export function stopPlayback({ clearCache = false } = {}) {
  stopReverseShuttle();
  cancelRvfc();
  hideBufferingPill();
  stopBufferHudTimer();
  clearGuestProbeTimer();
  activeMediaLoaded = false;
  demoPlayer?.pause();
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
  }
  if (proxyFrame) {
    proxyFrame.src = 'about:blank';
    proxyFrame.classList.remove('proxy-pulse');
  }
  lastBufSignature = '';
  const bufEl = document.getElementById('timelineBuffered');
  if (bufEl) bufEl.innerHTML = '';
  document.getElementById('hudBufferChip')?.classList.add('hidden');
  revokeActiveStream();
  if (clearCache) {
    clearStreamCache().catch(() => {});
  }
}

export async function loadAssetIntoPlayer(
  asset,
  preferredMode = null,
  initialTime = 0,
  { autoPlay = false, preserveLoop = false, clearCache = false } = {}
) {
  const gen = ++activeLoadGen;
  const keepIn = preserveLoop ? state.inPoint : null;
  const keepOut = preserveLoop ? state.outPoint : null;
  const prevRate = preserveLoop ? state.playbackRate : 1;

  stopPlayback({ clearCache });

  state.inPoint = keepIn;
  state.outPoint = keepOut;
  state.currentTime = Math.max(0, Number(initialTime) || 0);
  state.duration = (asset.durationMs || 0) / 1000 || (preserveLoop ? state.duration : 0);
  state.paused = true;
  state.playbackRate = prevRate;
  if (!preserveLoop) {
    state.fps = asset.fps || (window.DRIVEFRAME_CONFIG?.defaultFps ?? 24);
    guestDirectFallbackUsed = false;
    resetZoom();
  }

  const fpsSel = document.getElementById('fpsSelect');
  if (fpsSel) fpsSel.value = String(state.fps);
  const spdSel = document.getElementById('speedSelect');
  if (spdSel) spdSel.value = String(state.playbackRate);

  const openDriveBtn = document.getElementById('openInDriveBtn');

  videoEl.classList.add('hidden');
  demoCanvas.classList.add('hidden');
  proxyFrame.classList.add('hidden');
  demoPlayer?.setVisible(false);
  document.getElementById('composerTcBtn')?.classList.remove('hidden');
  document.getElementById('composerTcInput')?.classList.add('hidden');

  if (asset.source === 'demo') {
    state.playbackMode = 'demo';
    state.activeStreamFileId = asset.id;
    syncTransportModeUi();
    setTool(state.tool);
    renderQualitySelector();
    openDriveBtn?.classList.add('hidden');
    updateAssetBadges(asset);
    demoPlayer?.setVisible(true);
    hideStateOverlay();
    await demoPlayer.load(asset);
    if (gen !== activeLoadGen) return;
    state.duration = demoPlayer.duration;
    if (initialTime > 0) demoPlayer.currentTime = Math.min(initialTime, state.duration);
    syncOverlayGeometry();
    updateTimecodeUi();
    renderTimelineMarkers();
    setStreamPill('Demo Reel (24fps)', 'demo');
    return;
  }

  if (asset.source === 'local' && asset.localFile) {
    state.playbackMode = 'local';
    state.activeStreamFileId = asset.id;
    syncTransportModeUi();
    setTool(state.tool);
    renderQualitySelector();
    openDriveBtn?.classList.add('hidden');
    updateAssetBadges(asset);
    videoEl.classList.remove('hidden');
    videoEl.removeAttribute('crossorigin');
    videoEl.referrerPolicy = 'strict-origin-when-cross-origin';
    hideStateOverlay();
    const url = createLocalFileUrl(asset.localFile);
    videoEl.src = url;
    videoEl.load();
    setStreamPill('Original · Local Disk', 'synced');
    attachInitialSeekAndPlay(gen, initialTime, autoPlay);
    return;
  }

  // Google Drive or Local Bridge Asset
  openDriveBtn?.classList.toggle('hidden', !asset.webViewLink);
  const hasGuestKey = Boolean(getEffectiveApiKey());
  let mode = preferredMode;
  if (!mode) {
    mode = state.guestMode ? (hasGuestKey ? 'direct' : 'public-direct') : 'direct';
  }
  if (state.guestMode && !hasGuestKey && mode === 'direct') {
    mode = 'public-direct';
  }
  if (state.guestMode && mode === 'blob') {
    mode = hasGuestKey ? 'direct' : 'public-direct';
  }
  if (mode.startsWith('companion:') && !getActiveStreamInfo(asset, mode).isCompanion) {
    mode = state.guestMode && !hasGuestKey ? 'public-direct' : 'direct';
  }

  state.playbackMode = mode;
  const { file: streamFile, isCompanion, label: streamLabel } = getActiveStreamInfo(asset, mode);
  state.activeStreamFileId = streamFile?.id || asset.id;
  syncTransportModeUi();
  renderQualitySelector();
  updateAssetBadges(asset);

  // Toggle editable MM:SS composer input when using cross-origin Drive preview iframe
  document.getElementById('composerTcBtn')?.classList.toggle('hidden', mode === 'proxy');
  document.getElementById('composerTcInput')?.classList.toggle('hidden', mode !== 'proxy');

  if (mode === 'proxy') {
    proxyFrame.classList.remove('hidden');
    proxyFrame.src = getDriveProxyPreviewUrl(asset);
    hideStateOverlay();
    if (initialTime > 0) state.currentTime = initialTime;
    setTool('cursor');
    syncOverlayGeometry();
    updateTimecodeUi();
    renderTimelineMarkers();
    const spec = getActiveStreamPillSpec();
    setStreamPill(spec.text, spec.cls);
    if (!state.guestMode) {
      showToast('Drive Adaptive mode active — play/pause inside the video frame; pick any drawing tool to annotate.', 'info', 3800);
    }
    return;
  }

  // Re-enable canvas pointer interactions (click-to-play & annotations) when exiting proxy mode
  setTool(state.tool);
  videoEl.classList.remove('hidden');

  // Zero-setup Guest Public Direct HTML5 <video> stream (no API key / no login required!)
  // Automatically falls back silently to Google Drive /preview iframe if blocked, unsupported codec, or slow.
  const usePublicDirect = mode === 'public-direct' || (state.guestMode && !hasGuestKey && isCompanion);
  if (usePublicDirect) {
    const durEst = state.duration || (streamFile.durationMs || asset.durationMs || 0) / 1000;
    const mbpsStr = formatMbps(streamFile.size, durEst);
    showStateOverlay({
      title: isCompanion ? `Loading ${streamLabel}…` : 'Loading direct video player…',
      sub: `${streamFile.name}${streamFile.size ? ` (${formatBytes(streamFile.size)}${mbpsStr ? ` · ${mbpsStr}` : ''})` : ''} — unlocks Play/Pause, Spacebar & frame-by-frame controls.`,
      spinner: true,
      actions: [
        {
          label: 'Use Drive Preview',
          onClick: () => fallbackGuestToProxy(),
        },
      ],
    });

    // Opaque cross-origin media load (no CORS header required from drive.usercontent.google.com)
    videoEl.removeAttribute('crossorigin');
    videoEl.referrerPolicy = 'no-referrer';
    videoEl.src = getPublicDirectDriveUrl(streamFile);
    videoEl.playbackRate = state.playbackRate || 1;
    videoEl.load();

    const pillSpec = getActiveStreamPillSpec();
    setStreamPill(pillSpec.text, pillSpec.cls);
    startBufferHudTimer();
    attachInitialSeekAndPlay(gen, initialTime, autoPlay);

    // If Google returns a slow response / stalled probe, seamlessly switch to Drive /preview iframe
    clearGuestProbeTimer();
    guestProbeTimer = setTimeout(() => {
      if (gen !== activeLoadGen || activeMediaLoaded) return;
      fallbackGuestToProxy();
    }, 5500);
    return;
  }

  if (mode === 'blob') {
    try {
      showStateOverlay({
        title: `Downloading original file (${formatBytes(asset.size)})…`,
        sub: 'Full resolution, zero compression. Stays in browser memory only.',
        spinner: true,
        progress: 2,
        actions: [
          {
            label: 'Switch to Direct Turbo',
            onClick: () => loadAssetIntoPlayer(asset, 'direct', state.currentTime, { preserveLoop: true }),
          },
          {
            label: 'Use Drive Adaptive',
            onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime, { preserveLoop: true }),
          },
        ],
      });
      const blobUrl = await fetchDriveFileAsBlob(asset, ({ pct, label }) => {
        if (gen !== activeLoadGen) return;
        showStateOverlay({
          title: label,
          sub: 'Zero compression — original binary from Google Drive.',
          spinner: true,
          progress: pct,
          actions: [
            {
              label: 'Cancel / Adaptive',
              onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime, { preserveLoop: true }),
            },
          ],
        });
      });
      if (gen !== activeLoadGen) return;
      videoEl.removeAttribute('crossorigin');
      videoEl.referrerPolicy = 'strict-origin-when-cross-origin';
      videoEl.src = blobUrl;
      videoEl.load();
      setStreamPill('Original · Buffered RAM', 'synced');
      attachInitialSeekAndPlay(gen, initialTime, autoPlay);
    } catch (err) {
      if (gen !== activeLoadGen || err?.name === 'AbortError') return;
      showCodecOrStreamError(asset, err.message);
    }
    return;
  }

  // Default: Direct HTTP 206 Byte-Range Turbo Streaming (with 48 MB SW read-ahead prefetch)
  const useApiKeyOnly = Boolean(state.guestMode);
  const durEst = state.duration || (streamFile.durationMs || asset.durationMs || 0) / 1000;
  const mbpsStr = formatMbps(streamFile.size, durEst);
  showStateOverlay({
    title: isCompanion ? `Switching to ${streamLabel}…` : 'Opening direct turbo stream…',
    sub: `${streamFile.name}${streamFile.size ? ` (${formatBytes(streamFile.size)}${mbpsStr ? ` · ${mbpsStr}` : ''})` : ''} — 48 MB read-ahead cache active.`,
    spinner: true,
    actions: useApiKeyOnly
      ? [{ label: 'Use Drive Preview', onClick: () => fallbackGuestToProxy() }]
      : [],
  });

  const streamUrl = await buildDirectDriveUrl(streamFile, { useApiKeyOnly });
  if (gen !== activeLoadGen) return;

  if (!streamUrl) {
    if (useApiKeyOnly) {
      return loadAssetIntoPlayer(asset, 'public-direct', initialTime, { autoPlay, preserveLoop });
    }
    // SW not controlling (e.g. private browsing) — auto-switch for files <= 400MB or ask user
    if (streamFile.size > 0 && streamFile.size <= 400 * 1024 * 1024) {
      showToast('Service Worker inactive — buffering original file into browser memory.', 'warn');
      return loadAssetIntoPlayer(asset, 'blob', initialTime, { autoPlay, preserveLoop });
    }
    showStateOverlay({
      title: 'Direct 4K Turbo Engine needs a quick reload',
      sub: 'Reload once to activate the Service Worker read-ahead streamer, or pick another mode below.',
      spinner: false,
      actions: [
        { label: 'Reload Page', cls: 'btn-primary', onClick: () => location.reload() },
        { label: 'Buffer Original in RAM', onClick: () => loadAssetIntoPlayer(asset, 'blob', initialTime, { preserveLoop }) },
        { label: 'Open Drive Adaptive', onClick: () => loadAssetIntoPlayer(asset, 'proxy', initialTime, { preserveLoop }) },
      ],
    });
    return;
  }

  // Keep canvas untainted for same-origin SW stream; preserve Referer for restricted Google API keys
  videoEl.referrerPolicy = 'strict-origin-when-cross-origin';
  if (streamUrl.startsWith('https://www.googleapis.com/')) {
    videoEl.crossOrigin = 'anonymous';
  } else {
    videoEl.removeAttribute('crossorigin');
  }

  videoEl.src = streamUrl;
  videoEl.playbackRate = state.playbackRate || 1;
  videoEl.load();
  const pillSpec = getActiveStreamPillSpec();
  setStreamPill(pillSpec.text, pillSpec.cls);
  startBufferHudTimer();
  attachInitialSeekAndPlay(gen, initialTime, autoPlay);
}

function attachInitialSeekAndPlay(gen, initialTime, autoPlay) {
  if (initialTime <= 0 && !autoPlay) return;
  const onMeta = () => {
    if (gen !== activeLoadGen) return;
    if (initialTime > 0) {
      seekTo(initialTime);
    }
    if (autoPlay) {
      videoEl.playbackRate = state.playbackRate || 1;
      videoEl.play().catch(() => {});
    }
  };
  videoEl.addEventListener('loadedmetadata', onMeta, { once: true });
}

function showCodecOrStreamError(asset, message) {
  const lighter = findLighterCompanion();
  const actions = [
    { label: 'Retry Direct Turbo', cls: 'btn-primary', onClick: () => loadAssetIntoPlayer(asset, 'direct', state.currentTime, { preserveLoop: true }) },
  ];
  if (lighter) {
    actions.push({
      label: `Try ${lighter.label} (${formatBytes(lighter.size)})`,
      cls: 'btn-amber',
      onClick: () => loadAssetIntoPlayer(asset, `companion:${lighter.id}`, state.currentTime, { preserveLoop: true }),
    });
  }
  if (!state.guestMode) {
    actions.push({ label: 'Buffer Full Original', onClick: () => loadAssetIntoPlayer(asset, 'blob', state.currentTime, { preserveLoop: true }) });
  }
  actions.push({ label: 'Use Drive Adaptive Player', cls: lighter ? 'btn-secondary' : 'btn-amber', onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime, { preserveLoop: true }) });

  showStateOverlay({
    title: 'Could not decode stream in this browser',
    sub:
      message ||
      'This file may use a cinema codec browsers cannot decode natively (e.g. ProRes, DNxHR, or MKV/AC-3), hit Google Drive download quota, or access expired.',
    spinner: false,
    actions,
  });
}

function setStreamPill(text, cls) {
  const pill = document.getElementById('reviewStreamPill');
  if (!pill) return;
  pill.className = `spec-pill hide-md ${cls || ''}`.trim();
  pill.textContent = text;
}

export function updateAssetBadges(asset) {
  const titleEl = document.getElementById('reviewAssetTitle');
  const resPill = document.getElementById('reviewResPill');
  const hudRes = document.getElementById('hudResText');
  const { file: activeFile, isCompanion } = getActiveStreamInfo(asset, state.playbackMode);

  if (titleEl) {
    titleEl.textContent = asset.name;
    titleEl.title = `${asset.name} (${formatBytes(asset.size)})`;
  }

  const w = (state.playbackMode !== 'demo' && state.playbackMode !== 'proxy' && videoEl?.videoWidth) || activeFile?.width || asset.width || 0;
  const h = (state.playbackMode !== 'demo' && state.playbackMode !== 'proxy' && videoEl?.videoHeight) || activeFile?.height || asset.height || 0;
  const info = classifyResolution(w, h);

  if (resPill) {
    resPill.textContent = isCompanion ? `${info.label} · Sync` : info.label;
    resPill.className = `spec-pill ${info.tier === 'uhd' ? 'uhd' : info.tier === 'fhd' ? 'fhd' : ''}`;
    resPill.title = isCompanion
      ? `Playing ${activeFile?.name} (${info.dims || info.label}) — comments save to primary ${asset.name}`
      : info.dims
      ? `Original pixels: ${info.dims}`
      : 'Original resolution';
  }
  if (hudRes) {
    hudRes.textContent = info.dims ? `${info.dims} · ${state.fps}fps` : `${state.fps}fps`;
  }
}

function startRvfc() {
  cancelRvfc();
  if (!videoEl || typeof videoEl.requestVideoFrameCallback !== 'function') return;
  const onFrame = (_now, meta) => {
    if (!state.asset || state.playbackMode === 'demo' || state.playbackMode === 'proxy') return;
    handleTimeTick(meta?.mediaTime ?? videoEl.currentTime);
    if (!videoEl.paused) {
      rvfcId = videoEl.requestVideoFrameCallback(onFrame);
    }
  };
  rvfcId = videoEl.requestVideoFrameCallback(onFrame);
}

function cancelRvfc() {
  if (rvfcId != null && videoEl && typeof videoEl.cancelVideoFrameCallback === 'function') {
    videoEl.cancelVideoFrameCallback(rvfcId);
  }
  rvfcId = null;
}

function bindVideoEvents() {
  videoEl.volume = 0.85;

  videoEl.addEventListener('loadedmetadata', () => {
    clearGuestProbeTimer();
    activeMediaLoaded = true;
    hideStateOverlay();
    if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
      state.duration = videoEl.duration;
    }
    const { isCompanion } = getActiveStreamInfo();
    if (state.asset && videoEl.videoWidth) {
      // Preserve primary 4K master dimensions when playing a lighter 1080p companion
      if (!isCompanion) {
        state.asset.width = videoEl.videoWidth;
        state.asset.height = videoEl.videoHeight;
      }
      updateAssetBadges(state.asset);
      renderQualitySelector();
    }
    syncOverlayGeometry();
    updateTimecodeUi();
    renderTimelineMarkers();
    updateBufferedBar();
  });

  // Catch audio-only decode on unsupported camera codecs (e.g. 10-bit 4:2:2 XAVC / HEVC)
  // so zero-login guests never see a black frame when Google Drive's transcoded preview works.
  videoEl.addEventListener('loadeddata', () => {
    if (
      state.guestMode &&
      !guestDirectFallbackUsed &&
      (state.playbackMode === 'public-direct' || state.playbackMode === 'direct') &&
      videoEl.videoWidth === 0
    ) {
      fallbackGuestToProxy('Video codec not natively decoded in this browser — switched to Drive Preview.');
    }
  });

  videoEl.addEventListener('canplay', () => {
    clearGuestProbeTimer();
    activeMediaLoaded = true;
    hideStateOverlay();
    hideBufferingPill();
    updateBufferedBar();
  });

  videoEl.addEventListener('canplaythrough', () => {
    hideBufferingPill();
    updateBufferedBar();
  });

  videoEl.addEventListener('waiting', () => {
    if (!videoEl.paused && state.playbackMode !== 'local') {
      setStreamPill('Buffering…', 'uhd');
      scheduleBufferingPill();
      updateBufferedBar();
    }
  });

  videoEl.addEventListener('playing', () => {
    hideStateOverlay();
    hideBufferingPill();
    const spec = getActiveStreamPillSpec();
    setStreamPill(spec.text, spec.cls);
    syncPlayPauseUi();
    updateBufferedBar();
    startRvfc();
  });

  videoEl.addEventListener('play', () => {
    state.paused = false;
    state.pinnedViewCommentId = null;
    syncPlayPauseUi();
    startRvfc();
  });

  videoEl.addEventListener('pause', () => {
    state.paused = true;
    cancelRvfc();
    hideBufferingPill();
    const spec = getActiveStreamPillSpec();
    setStreamPill(spec.text, spec.cls);
    syncPlayPauseUi();
    handleTimeTick(videoEl.currentTime);
  });

  videoEl.addEventListener('timeupdate', () => {
    if (!isScrubbing) handleTimeTick(videoEl.currentTime);
  });

  videoEl.addEventListener('seeked', () => {
    hideBufferingPill();
    handleTimeTick(videoEl.currentTime);
    updateBufferedBar();
  });

  videoEl.addEventListener('progress', updateBufferedBar);

  videoEl.addEventListener('ended', () => {
    hideBufferingPill();
    if (state.loop) {
      seekTo(state.inPoint ?? 0);
      play();
    }
  });

  videoEl.addEventListener('error', () => {
    if (!state.asset || state.playbackMode === 'demo' || state.playbackMode === 'proxy') return;
    clearGuestProbeTimer();
    hideBufferingPill();

    // Auto-fallback for zero-login guests:
    // - `direct` (API key) failed -> try `proxy` with notice
    // - `public-direct` (silent zero-setup probe) failed -> drop silently into `proxy`
    if (state.guestMode && !guestDirectFallbackUsed) {
      const wasApiKey = state.playbackMode === 'direct' && Boolean(getEffectiveApiKey());
      fallbackGuestToProxy(
        wasApiKey
          ? 'Direct API-key stream unavailable (quota or referrer restriction) — switched to Drive Preview.'
          : ''
      );
      return;
    }

    const code = videoEl.error?.code;
    const msg =
      code === 4
        ? 'Format/codec not natively supported by this browser (e.g. ProRes/MKV/HEVC), unauthorized stream, or Drive quota limit.'
        : code === 2
        ? 'Network interruption while streaming from Google Drive.'
        : code === 3
        ? 'Video decode error on this frame.'
        : 'Could not play original stream.';
    showCodecOrStreamError(state.asset, msg);
  });
}

function handleTimeTick(t) {
  const clamped = Math.max(0, Math.min(state.duration || t || 0, Number(t) || 0));
  state.currentTime = clamped;

  // Enforce In/Out loop span during forward playback
  if (state.loop && !state.paused && state.outPoint != null && clamped >= state.outPoint) {
    seekTo(state.inPoint ?? 0);
    return;
  }

  updateTimecodeUi();
  renderAnnotations();
  emit('player:time', clamped);
}

export function play() {
  stopReverseShuttle();
  if (state.playbackMode === 'demo') {
    state.paused = false;
    state.pinnedViewCommentId = null;
    demoPlayer.play();
    syncPlayPauseUi();
    return;
  }
  if (state.playbackMode === 'proxy') {
    nudgeProxyPlayer();
    return;
  }
  state.pinnedViewCommentId = null;
  videoEl.play().catch(() => {});
}

export function pause() {
  stopReverseShuttle();
  shuttleLevel = 0;
  if (state.playbackMode === 'demo') {
    demoPlayer.pause();
    state.paused = true;
    syncPlayPauseUi();
    renderAnnotations();
    return;
  }
  if (state.playbackMode === 'proxy') return;
  videoEl.pause();
  state.paused = true;
  syncPlayPauseUi();
  renderAnnotations();
}

export function togglePlay() {
  if (state.playbackMode === 'proxy') {
    nudgeProxyPlayer();
    return;
  }
  if (state.paused) play();
  else pause();
}

export function seekTo(seconds, { pauseFirst = false } = {}) {
  if (pauseFirst) pause();
  const max = state.duration || 0;
  const target = Math.max(0, max > 0 ? Math.min(max, seconds) : Math.max(0, seconds));
  state.currentTime = target;
  if (state.playbackMode === 'demo') {
    demoPlayer.currentTime = target;
  } else if (state.playbackMode !== 'proxy') {
    try {
      videoEl.currentTime = target;
    } catch {}
  }
  updateTimecodeUi();
  renderAnnotations();
  emit('player:time', target);
}

export function stepFrames(deltaFrames) {
  if (state.playbackMode === 'proxy') {
    nudgeProxyPlayer();
    return;
  }
  pause();
  state.pinnedViewCommentId = null;
  const curFrame = timeToFrame(state.currentTime, state.fps);
  const maxFrame = state.duration > 0 ? timeToFrame(state.duration, state.fps) : curFrame + Math.max(0, deltaFrames);
  const nextFrame = Math.max(0, Math.min(maxFrame, curFrame + deltaFrames));
  seekTo(frameToTime(nextFrame, state.fps));
  flashHud(`${deltaFrames > 0 ? '+' : ''}${deltaFrames}f · F${nextFrame}`);
}

export function setPlaybackRate(rate) {
  state.playbackRate = Number(rate) || 1;
  if (state.playbackMode === 'demo') demoPlayer.playbackRate = state.playbackRate;
  else if (videoEl) videoEl.playbackRate = state.playbackRate;
  const sel = document.getElementById('speedSelect');
  if (sel && [...sel.options].some((o) => Number(o.value) === state.playbackRate)) {
    sel.value = String(state.playbackRate);
  }
}

/**
 * Pro NLE J / K / L Shuttle Controls
 */
export function shuttle(dir) {
  if (state.playbackMode === 'proxy') {
    nudgeProxyPlayer();
    return;
  }
  if (dir === 0) {
    pause();
    setPlaybackRate(1);
    flashHud('II PAUSE');
    return;
  }
  if (dir > 0) {
    stopReverseShuttle();
    shuttleLevel = shuttleLevel > 0 ? Math.min(4, shuttleLevel + 1) : 1;
    const speeds = [0, 1, 1.5, 2, 4];
    const spd = speeds[shuttleLevel];
    setPlaybackRate(spd);
    play();
    flashHud(`▶▶ ${spd}×`);
  } else {
    pause();
    shuttleLevel = shuttleLevel < 0 ? Math.max(-4, shuttleLevel - 1) : -1;
    const speeds = [0, 1, 2, 4, 8];
    const mult = speeds[Math.abs(shuttleLevel)];
    flashHud(`◀◀ -${mult}×`);
    startReverseShuttle(mult);
  }
}

function startReverseShuttle(mult) {
  stopReverseShuttle();
  const stepMs = 42;
  reverseShuttleTimer = setInterval(() => {
    const next = state.currentTime - (stepMs / 1000) * mult;
    if (next <= 0) {
      seekTo(0);
      stopReverseShuttle();
      shuttleLevel = 0;
      return;
    }
    seekTo(next);
  }, stepMs);
}

function stopReverseShuttle() {
  if (reverseShuttleTimer) {
    clearInterval(reverseShuttleTimer);
    reverseShuttleTimer = null;
  }
}

export function setInPoint() {
  state.inPoint = state.currentTime;
  if (state.outPoint != null && state.outPoint <= state.inPoint) state.outPoint = null;
  updateLoopSpanUi();
  flashHud(`IN ${formatTimecode(state.inPoint, state.fps, 'smpte', true)}`);
}

export function setOutPoint() {
  state.outPoint = state.currentTime;
  if (state.inPoint != null && state.outPoint <= state.inPoint) state.inPoint = 0;
  updateLoopSpanUi();
  flashHud(`OUT ${formatTimecode(state.outPoint, state.fps, 'smpte', true)}`);
}

export function toggleLoop() {
  state.loop = !state.loop;
  document.getElementById('loopToggleBtn')?.classList.toggle('active', state.loop);
  if (!state.loop && state.inPoint != null && state.outPoint != null) {
    // Keep markers visible unless cleared
  }
  flashHud(state.loop ? 'LOOP ON' : 'LOOP OFF');
}

function updateLoopSpanUi() {
  const span = document.getElementById('timelineLoopSpan');
  const inBtn = document.getElementById('setInBtn');
  const outBtn = document.getElementById('setOutBtn');
  inBtn?.classList.toggle('active', state.inPoint != null);
  outBtn?.classList.toggle('active', state.outPoint != null);
  if (!span || !state.duration) return;
  if (state.inPoint == null && state.outPoint == null) {
    span.classList.add('hidden');
    return;
  }
  const s = (state.inPoint ?? 0) / state.duration;
  const e = (state.outPoint ?? state.duration) / state.duration;
  span.classList.remove('hidden');
  span.style.left = `${Math.max(0, s * 100)}%`;
  span.style.width = `${Math.max(0.5, (e - s) * 100)}%`;
}

function syncPlayPauseUi() {
  const playIc = document.getElementById('playIcon');
  const pauseIc = document.getElementById('pauseIcon');
  if (playIc) playIc.classList.toggle('hidden', !state.paused);
  if (pauseIc) pauseIc.classList.toggle('hidden', state.paused);
}

export function updateTimecodeUi() {
  const tcCur = document.getElementById('tcCurrent');
  const tcTot = document.getElementById('tcTotal');
  const hudFrame = document.getElementById('hudFrameChip');
  const played = document.getElementById('timelinePlayed');
  const head = document.getElementById('timelinePlayhead');
  const compTc = document.getElementById('composerTcLabel');

  if (tcCur) tcCur.textContent = formatTimecode(state.currentTime, state.fps, state.tcMode);
  if (tcTot) tcTot.textContent = formatTimecode(state.duration, state.fps, state.tcMode);

  if (hudFrame) {
    const fNum = timeToFrame(state.currentTime, state.fps);
    hudFrame.firstElementChild.textContent = `F${fNum}`;
  }

  const pct = state.duration > 0 ? Math.max(0, Math.min(100, (state.currentTime / state.duration) * 100)) : 0;
  if (played) played.style.width = `${pct}%`;
  if (head) head.style.left = `${pct}%`;
  timelineZone?.setAttribute('aria-valuenow', pct.toFixed(1));

  if (compTc) {
    const displayT = state.composerLockedTime != null ? state.composerLockedTime : state.currentTime;
    const base = formatTimecode(displayT, state.fps, 'smpte', true);
    compTc.textContent =
      state.composerEndTime != null && state.composerEndTime > displayT
        ? `${base} → ${formatTimecode(state.composerEndTime, state.fps, 'smpte', true)}`
        : base;
  }

  const tcInp = document.getElementById('composerTcInput');
  if (tcInp && state.playbackMode === 'proxy' && document.activeElement !== tcInp) {
    const displayT = state.composerLockedTime != null ? state.composerLockedTime : state.currentTime;
    const safe = Math.max(0, Math.round(displayT));
    const h = Math.floor(safe / 3600);
    const m = Math.floor(safe / 60) % 60;
    const s = safe % 60;
    const p2 = (n) => String(n).padStart(2, '0');
    tcInp.value = h > 0 ? `${h}:${p2(m)}:${p2(s)}` : `${p2(m)}:${p2(s)}`;
  }
}

function updateBufferedBar() {
  const el = document.getElementById('timelineBuffered');
  const chip = document.getElementById('hudBufferChip');
  const chipTxt = document.getElementById('hudBufferText');
  const dur = state.duration || 0;

  if (!videoEl || !dur || state.playbackMode === 'demo' || state.playbackMode === 'proxy') {
    if (el && lastBufSignature !== '') {
      el.innerHTML = '';
      lastBufSignature = '';
    }
    chip?.classList.add('hidden');
    return;
  }

  let aheadSec = 0;
  let reachedEof = false;
  const segments = [];
  const cur = Number(videoEl.currentTime) || state.currentTime || 0;

  try {
    const buf = videoEl.buffered;
    const len = buf ? buf.length : 0;
    for (let i = 0; i < len; i++) {
      const s = Math.max(0, Math.min(dur, buf.start(i)));
      const e = Math.max(s, Math.min(dur, buf.end(i)));
      if (e - s < 0.05) continue;
      segments.push([s, e]);
      if (cur >= s - 0.35 && cur <= e + 0.15) {
        aheadSec = Math.max(aheadSec, e - cur);
        if (dur - e <= 0.6) reachedEof = true;
      }
    }
  } catch {}

  if (el) {
    const sig = segments.map(([s, e]) => `${((s / dur) * 100).toFixed(2)}:${(((e - s) / dur) * 100).toFixed(2)}`).join('|');
    if (sig !== lastBufSignature) {
      lastBufSignature = sig;
      el.innerHTML = '';
      for (const [s, e] of segments) {
        const segEl = document.createElement('div');
        segEl.className = 'timeline-buf-seg';
        segEl.style.left = `${(s / dur) * 100}%`;
        segEl.style.width = `${Math.max(0.25, ((e - s) / dur) * 100)}%`;
        el.appendChild(segEl);
      }
    }
  }

  if (!chip || !chipTxt) return;

  const { file } = getActiveStreamInfo();
  const mbps = formatMbps(file?.size, dur);

  if (state.playbackMode === 'local') {
    chip.className = 'hud-chip mono buf-good';
    chipTxt.textContent = mbps ? `Local · ${mbps}` : 'Local Disk';
    chip.title = 'Playing directly from local disk — zero network buffering';
    return;
  }

  if (state.playbackMode === 'blob') {
    chip.className = 'hud-chip mono buf-good';
    chipTxt.textContent = mbps ? `${mbps} · RAM 100%` : 'RAM 100%';
    chip.title = 'Entire original file buffered in browser memory';
    return;
  }

  const aheadLabel = reachedEof
    ? 'EOF buffered'
    : aheadSec >= 60
    ? `+${Math.round(aheadSec)}s buf`
    : aheadSec >= 10
    ? `+${Math.round(aheadSec)}s buf`
    : `+${aheadSec.toFixed(1)}s buf`;

  chipTxt.textContent = mbps ? `${mbps} · ${aheadLabel}` : aheadLabel;

  let healthCls = 'buf-low';
  if (reachedEof || aheadSec >= 6) healthCls = 'buf-good';
  else if (aheadSec >= 2.5) healthCls = 'buf-warn';
  chip.className = `hud-chip mono ${healthCls}`;

  // Refresh SW cache stats occasionally for rich hover diagnostics
  const now = Date.now();
  if (state.swReady && now - lastStatsFetchAt > 4000) {
    lastStatsFetchAt = now;
    getStreamStats()
      .then((st) => {
        if (st?.ok) cachedSwStats = st;
      })
      .catch(() => {});
  }

  if (cachedSwStats) {
    const cachedStr = formatBytes(cachedSwStats.cachedBytes || 0);
    const speedStr = cachedSwStats.lastBps ? ` · Last fetch ${formatBytes(cachedSwStats.lastBps)}/s` : '';
    chip.title = `Turbo SW v${cachedSwStats.version || '2'} · ${cachedStr} cached (${cachedSwStats.hits || 0} hits / ${cachedSwStats.misses || 0} misses)${speedStr}`;
  } else {
    chip.title = 'Estimated stream bitrate & seconds buffered ahead of playhead (pause briefly to build extra cushion)';
  }
}

export function renderTimelineMarkers() {
  const lane = document.getElementById('timelineMarkersLane');
  const rangeLane = document.getElementById('timelineRangeLane');
  if (!lane || !rangeLane) return;
  lane.innerHTML = '';
  rangeLane.innerHTML = '';
  const dur = state.duration || 0;
  if (dur <= 0) return;

  for (const c of state.comments) {
    const pct = Math.max(0, Math.min(100, (c.time / dur) * 100));
    const meta = TAG_META[c.tag] || TAG_META.note;

    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = `timeline-marker-pin${c.resolved ? ' resolved' : ''}${c.annotations?.length ? ' has-drawing' : ''}${state.activeCommentId === c.id ? ' active' : ''}`;
    pin.style.left = `${pct}%`;
    pin.style.background = meta.pinColor;
    pin.textContent = (c.author || 'R').trim()[0]?.toUpperCase() || '•';
    pin.dataset.commentId = c.id;
    pin.title = `${formatTimecode(c.time, state.fps, 'smpte', true)} — ${c.author}: ${c.text}`;

    pin.addEventListener('pointerdown', (e) => e.stopPropagation());
    pin.addEventListener('click', (e) => {
      e.stopPropagation();
      emit('comment:jump', c.id);
    });
    pin.addEventListener('pointerenter', () => {
      showTimelineTooltip(pct, c.time, `${c.author}: ${c.text}`);
    });
    lane.appendChild(pin);

    if (c.endTime != null && c.endTime > c.time) {
      const endPct = Math.max(pct + 0.5, Math.min(100, (c.endTime / dur) * 100));
      const bar = document.createElement('div');
      bar.className = `comment-range-bar${state.activeCommentId === c.id ? ' active' : ''}`;
      bar.style.left = `${pct}%`;
      bar.style.width = `${endPct - pct}%`;
      bar.style.background = meta.pinColor;
      bar.style.opacity = c.resolved ? '0.35' : '0.78';
      bar.addEventListener('pointerdown', (e) => e.stopPropagation());
      bar.addEventListener('click', (e) => {
        e.stopPropagation();
        emit('comment:jump', c.id);
      });
      rangeLane.appendChild(bar);
    }
  }

  updateLoopSpanUi();
}

function showTimelineTooltip(pct, sec, note = '') {
  const tip = document.getElementById('timelineHoverTip');
  const tc = document.getElementById('hoverTipTc');
  const nt = document.getElementById('hoverTipNote');
  if (!tip || !tc || !nt) return;
  tip.classList.remove('hidden');
  tip.style.left = `${Math.max(7, Math.min(93, pct))}%`;
  tc.textContent = `${formatTimecode(sec, state.fps, 'smpte', true)} · F${timeToFrame(sec, state.fps)}`;
  if (note) {
    nt.textContent = note;
    nt.classList.remove('hidden');
  } else {
    nt.classList.add('hidden');
  }
}

function bindTimelineEvents() {
  const getTimeFromPointer = (ev) => {
    const rect = timelineZone.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
    return { frac, time: frac * (state.duration || 0) };
  };

  timelineZone.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || !state.duration) return;
    isScrubbing = true;
    timelineZone.classList.add('scrubbing');
    timelineZone.setPointerCapture(ev.pointerId);
    state.pinnedViewCommentId = null;
    const { frac, time } = getTimeFromPointer(ev);
    seekTo(time);
    showTimelineTooltip(frac * 100, time);
  });

  timelineZone.addEventListener('pointermove', (ev) => {
    if (!state.duration) return;
    const { frac, time } = getTimeFromPointer(ev);
    if (isScrubbing) {
      seekTo(time);
    }
    const nearComment = state.comments.find((c) => Math.abs(c.time - time) < Math.max(0.25, state.duration * 0.012));
    showTimelineTooltip(frac * 100, time, nearComment ? `${nearComment.author}: ${nearComment.text}` : '');
  });

  const endScrub = () => {
    if (!isScrubbing) return;
    isScrubbing = false;
    timelineZone.classList.remove('scrubbing');
  };
  timelineZone.addEventListener('pointerup', endScrub);
  timelineZone.addEventListener('pointercancel', endScrub);
  timelineZone.addEventListener('pointerleave', () => {
    if (!isScrubbing) document.getElementById('timelineHoverTip')?.classList.add('hidden');
  });
}

function bindTransportControls() {
  document.getElementById('playPauseBtn')?.addEventListener('click', togglePlay);
  document.getElementById('stepBack1Btn')?.addEventListener('click', () => stepFrames(-1));
  document.getElementById('stepFwd1Btn')?.addEventListener('click', () => stepFrames(1));
  document.getElementById('stepBack10Btn')?.addEventListener('click', () => stepFrames(-10));
  document.getElementById('stepFwd10Btn')?.addEventListener('click', () => stepFrames(10));
  document.getElementById('setInBtn')?.addEventListener('click', setInPoint);
  document.getElementById('setOutBtn')?.addEventListener('click', setOutPoint);
  document.getElementById('loopToggleBtn')?.addEventListener('click', toggleLoop);

  document.getElementById('timecodeBtn')?.addEventListener('click', () => {
    const order = ['smpte', 'frames', 'seconds'];
    state.tcMode = order[(order.indexOf(state.tcMode) + 1) % order.length];
    updateTimecodeUi();
    flashHud(state.tcMode === 'smpte' ? 'SMPTE TC' : state.tcMode === 'frames' ? 'FRAMES' : 'SECONDS');
  });

  document.getElementById('fpsSelect')?.addEventListener('change', (e) => {
    state.fps = Number(e.target.value) || 24;
    if (state.asset) updateAssetBadges(state.asset);
    updateTimecodeUi();
    emit('review:metaChanged');
  });

  document.getElementById('speedSelect')?.addEventListener('change', (e) => {
    setPlaybackRate(Number(e.target.value));
    flashHud(`${state.playbackRate}×`);
  });

  const volSlider = document.getElementById('volumeSlider');
  const muteBtn = document.getElementById('muteBtn');
  const syncMuteIcon = () => {
    const muted = videoEl.muted || videoEl.volume === 0;
    document.getElementById('volOnIcon')?.classList.toggle('hidden', muted);
    document.getElementById('volOffIcon')?.classList.toggle('hidden', !muted);
  };
  volSlider?.addEventListener('input', () => {
    videoEl.volume = Number(volSlider.value);
    videoEl.muted = videoEl.volume === 0;
    syncMuteIcon();
  });
  muteBtn?.addEventListener('click', () => {
    videoEl.muted = !videoEl.muted;
    syncMuteIcon();
  });

  document.getElementById('fullscreenBtn')?.addEventListener('click', () => {
    const target = document.getElementById('reviewView');
    if (!document.fullscreenElement) {
      target?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  document.getElementById('playbackModeSelect')?.addEventListener('change', (e) => {
    if (!state.asset) return;
    const nextMode = e.target.value;
    if (nextMode !== 'proxy') guestDirectFallbackUsed = false;
    const wasPlaying = !state.paused && state.playbackMode !== 'proxy';
    loadAssetIntoPlayer(state.asset, nextMode, state.currentTime, {
      autoPlay: wasPlaying,
      preserveLoop: true,
    });
  });

  document.getElementById('openInDriveBtn')?.addEventListener('click', () => {
    if (state.asset?.webViewLink) window.open(state.asset.webViewLink, '_blank', 'noopener');
  });
}

/* ==========================================================================
   4K PIXEL-INSPECTION ZOOM & PAN
   ========================================================================== */

export function setZoom(level) {
  state.zoom = level === 'fit' ? 'fit' : Number(level);
  if (state.zoom === 'fit') {
    state.panX = 0;
    state.panY = 0;
  }
  applyTransform();
  document.querySelectorAll('.zoom-hud [data-zoom]').forEach((b) => {
    b.classList.toggle('active', String(b.dataset.zoom) === String(state.zoom));
  });
  flashHud(state.zoom === 'fit' ? 'ZOOM FIT' : `ZOOM ${Math.round(state.zoom * 100)}%`);
}

export function resetZoom() {
  state.zoom = 'fit';
  state.panX = 0;
  state.panY = 0;
  applyTransform();
  document.querySelectorAll('.zoom-hud [data-zoom]').forEach((b) => {
    b.classList.toggle('active', b.dataset.zoom === 'fit');
  });
}

function applyTransform() {
  if (!transformLayer) return;
  const scale = state.zoom === 'fit' ? 1 : state.zoom;
  if (scale === 1 && state.panX === 0 && state.panY === 0) {
    transformLayer.style.transform = '';
    return;
  }
  transformLayer.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${scale})`;
}

function bindZoomPanEvents() {
  document.querySelectorAll('.zoom-hud [data-zoom]').forEach((btn) => {
    btn.addEventListener('click', () => setZoom(btn.dataset.zoom));
  });

  stageEl.addEventListener(
    'wheel',
    (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      const levels = ['fit', 1, 2, 4];
      const curIdx = Math.max(0, levels.findIndex((x) => String(x) === String(state.zoom)));
      const nextIdx = ev.deltaY < 0 ? Math.min(levels.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
      setZoom(levels[nextIdx]);
    },
    { passive: false }
  );

  // Pan when zoomed in (Alt+drag, middle mouse drag, or cursor tool drag)
  stageEl.addEventListener('pointerdown', (ev) => {
    const canPan =
      ev.button === 1 ||
      ev.altKey ||
      (state.zoom !== 'fit' && state.tool === 'cursor' && ev.target?.id === 'annotationCanvas');
    if (!canPan) return;
    if (ev.target?.closest?.('.annotation-dock, .viewport-hud-top')) return;
    panDrag = { x: ev.clientX, y: ev.clientY, origX: state.panX, origY: state.panY };
    stageEl.style.cursor = 'grabbing';
  });

  window.addEventListener('pointermove', (ev) => {
    if (!panDrag) return;
    state.panX = panDrag.origX + (ev.clientX - panDrag.x);
    state.panY = panDrag.origY + (ev.clientY - panDrag.y);
    applyTransform();
  });

  window.addEventListener('pointerup', () => {
    if (!panDrag) return;
    panDrag = null;
    stageEl.style.cursor = '';
  });
}
