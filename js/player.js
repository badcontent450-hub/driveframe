/**
 * Frame-Accurate Video Player, Precision Timeline Scrubber, Zoom/Pan & J/K/L Shuttle
 */

import { state, emit, TAG_META, showToast } from './state.js';
import { formatTimecode, timeToFrame, frameToTime, classifyResolution, formatBytes } from './timecode.js';
import {
  buildDirectDriveUrl,
  fetchDriveFileAsBlob,
  createLocalFileUrl,
  getDriveProxyPreviewUrl,
  revokeActiveStream,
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

export function getDemoPlayer() {
  return demoPlayer;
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

export function stopPlayback() {
  stopReverseShuttle();
  cancelRvfc();
  demoPlayer?.pause();
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
  }
  if (proxyFrame) {
    proxyFrame.src = 'about:blank';
  }
  revokeActiveStream();
}

export async function loadAssetIntoPlayer(asset, preferredMode = null, initialTime = 0) {
  stopPlayback();
  state.inPoint = null;
  state.outPoint = null;
  state.currentTime = 0;
  state.duration = (asset.durationMs || 0) / 1000;
  state.paused = true;
  state.playbackRate = 1;
  state.fps = asset.fps || (window.DRIVEFRAME_CONFIG?.defaultFps ?? 24);
  resetZoom();

  const fpsSel = document.getElementById('fpsSelect');
  if (fpsSel) fpsSel.value = String(state.fps);
  const spdSel = document.getElementById('speedSelect');
  if (spdSel) spdSel.value = '1';

  const modeSelect = document.getElementById('playbackModeSelect');
  const openDriveBtn = document.getElementById('openInDriveBtn');

  videoEl.classList.add('hidden');
  demoCanvas.classList.add('hidden');
  proxyFrame.classList.add('hidden');
  demoPlayer?.setVisible(false);
  document.getElementById('composerTcBtn')?.classList.remove('hidden');
  document.getElementById('composerTcInput')?.classList.add('hidden');

  updateAssetBadges(asset);

  if (asset.source === 'demo') {
    state.playbackMode = 'demo';
    modeSelect?.classList.add('hidden');
    openDriveBtn?.classList.add('hidden');
    demoPlayer?.setVisible(true);
    hideStateOverlay();
    await demoPlayer.load(asset);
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
    modeSelect?.classList.add('hidden');
    openDriveBtn?.classList.add('hidden');
    videoEl.classList.remove('hidden');
    hideStateOverlay();
    const url = createLocalFileUrl(asset.localFile);
    videoEl.src = url;
    videoEl.load();
    setStreamPill('Original · Local Disk', 'synced');
    if (initialTime > 0) {
      videoEl.addEventListener('loadedmetadata', () => seekTo(initialTime), { once: true });
    }
    return;
  }

  // Google Drive or Local Bridge Asset
  modeSelect?.classList.toggle('hidden', Boolean(state.guestMode));
  openDriveBtn?.classList.toggle('hidden', !asset.webViewLink);
  const mode = state.guestMode ? 'proxy' : preferredMode || 'direct';
  state.playbackMode = mode;
  if (modeSelect) modeSelect.value = mode;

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
    setStreamPill(state.guestMode ? 'Public Stream · No Login' : 'Drive Proxy Embed', state.guestMode ? 'fhd' : '');
    if (!state.guestMode) {
      showToast('Proxy mode active — select any drawing tool to annotate over the player.', 'info', 3800);
    }
    return;
  }

  videoEl.classList.remove('hidden');

  if (mode === 'blob') {
    try {
      showStateOverlay({
        title: `Downloading original file (${formatBytes(asset.size)})…`,
        sub: 'Full resolution, zero compression. Stays in browser memory only.',
        spinner: true,
        progress: 2,
        actions: [
          {
            label: 'Switch to Direct Stream',
            onClick: () => loadAssetIntoPlayer(asset, 'direct', state.currentTime),
          },
          {
            label: 'Use Drive Proxy',
            onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime),
          },
        ],
      });
      const blobUrl = await fetchDriveFileAsBlob(asset, ({ pct, label }) => {
        showStateOverlay({
          title: label,
          sub: 'Zero compression — original binary from Google Drive.',
          spinner: true,
          progress: pct,
          actions: [
            {
              label: 'Cancel / Proxy',
              onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime),
            },
          ],
        });
      });
      videoEl.src = blobUrl;
      videoEl.load();
      setStreamPill('Original · Buffered', 'synced');
      if (initialTime > 0) {
        videoEl.addEventListener('loadedmetadata', () => seekTo(initialTime), { once: true });
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      showCodecOrStreamError(asset, err.message);
    }
    return;
  }

  // Default: Direct HTTP 206 Byte-Range Streaming via Service Worker (or Local Bridge)
  showStateOverlay({
    title: 'Opening direct original-quality stream…',
    sub: `${asset.name} (${formatBytes(asset.size)}) — HTTP 206 byte-range direct from Google Drive.`,
    spinner: true,
  });

  const streamUrl = await buildDirectDriveUrl(asset);
  if (!streamUrl) {
    // SW not controlling (e.g. private browsing) — auto-switch for files <= 400MB or ask user
    if (asset.size > 0 && asset.size <= 400 * 1024 * 1024) {
      showToast('Service Worker inactive — buffering original file into browser memory.', 'warn');
      return loadAssetIntoPlayer(asset, 'blob', initialTime);
    }
    showStateOverlay({
      title: 'Direct 4K Stream Engine needs a quick reload',
      sub: 'Reload once to activate the Service Worker byte-range streamer, or pick another mode below.',
      spinner: false,
      actions: [
        { label: 'Reload Page', cls: 'btn-primary', onClick: () => location.reload() },
        { label: 'Buffer Original in RAM', onClick: () => loadAssetIntoPlayer(asset, 'blob', initialTime) },
        { label: 'Open Drive Proxy', onClick: () => loadAssetIntoPlayer(asset, 'proxy', initialTime) },
      ],
    });
    return;
  }

  videoEl.src = streamUrl;
  videoEl.load();
  setStreamPill(asset.source === 'bridge' ? 'Original · Bridge 206' : 'Original · Direct 206', 'synced');
  if (initialTime > 0) {
    videoEl.addEventListener('loadedmetadata', () => seekTo(initialTime), { once: true });
  }
}

function showCodecOrStreamError(asset, message) {
  showStateOverlay({
    title: 'Could not decode original stream in this browser',
    sub:
      message ||
      'This file may use a cinema codec browsers cannot decode natively (e.g. ProRes, DNxHR, or MKV/AC-3), or access expired.',
    spinner: false,
    actions: [
      { label: 'Retry Direct 206', cls: 'btn-primary', onClick: () => loadAssetIntoPlayer(asset, 'direct', state.currentTime) },
      { label: 'Buffer Full Original', onClick: () => loadAssetIntoPlayer(asset, 'blob', state.currentTime) },
      { label: 'Use Drive Proxy Player', cls: 'btn-amber', onClick: () => loadAssetIntoPlayer(asset, 'proxy', state.currentTime) },
    ],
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

  if (titleEl) {
    titleEl.textContent = asset.name;
    titleEl.title = `${asset.name} (${formatBytes(asset.size)})`;
  }

  const w = (state.playbackMode !== 'demo' && videoEl?.videoWidth) || asset.width || 0;
  const h = (state.playbackMode !== 'demo' && videoEl?.videoHeight) || asset.height || 0;
  const info = classifyResolution(w, h);

  if (resPill) {
    resPill.textContent = info.label;
    resPill.className = `spec-pill ${info.tier === 'uhd' ? 'uhd' : info.tier === 'fhd' ? 'fhd' : ''}`;
    resPill.title = info.dims ? `Original pixels: ${info.dims}` : 'Original resolution';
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
    hideStateOverlay();
    if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
      state.duration = videoEl.duration;
    }
    if (state.asset && videoEl.videoWidth) {
      state.asset.width = videoEl.videoWidth;
      state.asset.height = videoEl.videoHeight;
      updateAssetBadges(state.asset);
    }
    syncOverlayGeometry();
    updateTimecodeUi();
    renderTimelineMarkers();
    updateBufferedBar();
  });

  videoEl.addEventListener('canplay', () => {
    hideStateOverlay();
    updateBufferedBar();
  });

  videoEl.addEventListener('waiting', () => {
    if (!videoEl.paused && state.playbackMode !== 'local') {
      setStreamPill('Buffering 206…', '');
    }
  });

  videoEl.addEventListener('playing', () => {
    hideStateOverlay();
    if (state.asset?.source === 'drive') setStreamPill('Original · Direct 206', 'synced');
    else if (state.asset?.source === 'bridge') setStreamPill('Original · Bridge 206', 'synced');
    syncPlayPauseUi();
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
    syncPlayPauseUi();
    handleTimeTick(videoEl.currentTime);
  });

  videoEl.addEventListener('timeupdate', () => {
    if (!isScrubbing) handleTimeTick(videoEl.currentTime);
  });

  videoEl.addEventListener('seeked', () => {
    handleTimeTick(videoEl.currentTime);
  });

  videoEl.addEventListener('progress', updateBufferedBar);

  videoEl.addEventListener('ended', () => {
    if (state.loop) {
      seekTo(state.inPoint ?? 0);
      play();
    }
  });

  videoEl.addEventListener('error', () => {
    if (!state.asset || state.playbackMode === 'demo' || state.playbackMode === 'proxy') return;
    const code = videoEl.error?.code;
    const msg =
      code === 4
        ? 'Format/codec not natively supported by this browser (e.g. ProRes/MKV/HEVC) or unauthorized stream.'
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
  if (state.playbackMode === 'proxy') return;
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
  if (!el || !videoEl || !state.duration || !videoEl.buffered?.length) return;
  try {
    const end = videoEl.buffered.end(videoEl.buffered.length - 1);
    el.style.width = `${Math.min(100, (end / state.duration) * 100)}%`;
  } catch {}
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
    loadAssetIntoPlayer(state.asset, e.target.value, state.currentTime);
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
