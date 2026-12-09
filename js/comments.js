/**
 * Timestamped Feedback Sidebar, Composer, Threading, Conflict-Free Merge,
 * Zero-Login Guest Commenting (via Google Apps Script Relay) & Google Drive Auto-Sync.
 */

import {
  state,
  on,
  uid,
  TAG_META,
  STORAGE_KEYS,
  loadLocalReview,
  saveLocalReview,
  getStackForAsset,
  showToast,
} from './state.js';
import {
  formatTimecode,
  timeToFrame,
  formatRelativeTime,
  getInitials,
  parseTimecodeInput,
  pad2,
} from './timecode.js';
import { buildAnnotationMiniSvg, renderAnnotations, resetDraftSilent, setTool, updateDraftUi } from './annotations.js';
import { renderTimelineMarkers, seekTo, pause, updateTimecodeUi, updateAssetBadges, renderQualitySelector } from './player.js';
import { isSignedIn, loadReviewFromDrive, saveReviewToDrive } from './driveApi.js';
import {
  configureShareHandlers,
  mergeReviewComments,
  postPublicActionViaRelay,
  startLiveSync,
  stopLiveSync,
  noteLocalSaveTimestamp,
  pollOnce,
  buildShareUrl,
} from './shareSync.js';
import { DEMO_REVIEWS } from './demoData.js';

let syncTimer = null;
let openReplyId = null;

function formatMmSs(seconds) {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor(safe / 60) % 60;
  const s = safe % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

export function initComments() {
  configureShareHandlers({
    saveReviewNow,
    buildReviewPayload,
    onRemoteReviewMerged: (remote) => {
      syncStatusDropdownUi();
      if (remote?.duration > 0 && !state.duration) {
        state.duration = Number(remote.duration);
        updateTimecodeUi();
      }
      if (state.guestMode && Array.isArray(remote?.companions) && remote.companions.length && !state.companionRenditions.length) {
        state.companionRenditions = remote.companions;
        renderQualitySelector();
      }
      renderGuestBanner();
      // Avoid blowing away an in-progress reply text input during background polling
      const activeReplyEl = document.activeElement?.closest?.('[data-reply-input]');
      if (!activeReplyEl) {
        renderCommentsList();
      }
      renderTimelineMarkers();
      renderAnnotations();
    },
  });

  // Restore reviewer name
  const savedName = localStorage.getItem(STORAGE_KEYS.reviewerName);
  if (savedName) state.reviewerName = savedName;
  const nameInput = document.getElementById('reviewerNameInput');
  if (nameInput) {
    nameInput.value = state.reviewerName;
    nameInput.addEventListener('input', () => {
      state.reviewerName = nameInput.value.trim() || (state.guestMode ? 'Guest' : 'Reviewer');
      localStorage.setItem(STORAGE_KEYS.reviewerName, state.reviewerName);
    });
  }

  // Filter chips
  document.querySelectorAll('#commentFilterRow .filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.commentFilter = btn.dataset.filter;
      document.querySelectorAll('#commentFilterRow .filter-chip').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      renderCommentsList();
    });
  });

  document.getElementById('commentSortSelect')?.addEventListener('change', (e) => {
    state.commentSort = e.target.value;
    renderCommentsList();
  });

  document.getElementById('commentSearchInput')?.addEventListener('input', (e) => {
    state.commentSearch = e.target.value;
    renderCommentsList();
  });

  // Asset review status selector
  const statusSel = document.getElementById('assetStatusSelect');
  statusSel?.addEventListener('change', () => {
    if (state.guestMode) {
      syncStatusDropdownUi();
      return;
    }
    state.reviewStatus = statusSel.value;
    statusSel.dataset.status = statusSel.value;
    scheduleReviewSave();
  });

  // Editable MM:SS timestamp input for cross-origin Drive preview iframe mode
  const tcInput = document.getElementById('composerTcInput');
  tcInput?.addEventListener('change', () => {
    const parsed = parseTimecodeInput(tcInput.value, state.fps);
    if (parsed == null) {
      tcInput.value = formatMmSs(state.currentTime);
      return;
    }
    const max = state.duration > 0 ? state.duration : parsed;
    const clamped = Math.max(0, Math.min(max, parsed));
    state.composerLockedTime = clamped;
    seekTo(clamped);
    tcInput.value = formatMmSs(clamped);
  });
  tcInput?.addEventListener('keydown', (e) => e.stopPropagation());

  // Composer timestamp lock / auto-pause on typing
  const compInput = document.getElementById('composerInput');
  compInput?.addEventListener('focus', () => {
    if (!state.paused) pause();
    if (state.composerLockedTime == null) {
      state.composerLockedTime = state.currentTime;
      updateTimecodeUi();
    }
  });

  compInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitComment();
    }
  });

  document.getElementById('composerTcBtn')?.addEventListener('click', () => {
    if (state.composerLockedTime != null) {
      state.composerLockedTime = null;
      state.composerEndTime = null;
      showToast('Timestamp unlocked — tracks playhead.', 'info', 1800);
    } else {
      state.composerLockedTime = state.currentTime;
      showToast(`Locked to ${formatTimecode(state.currentTime, state.fps, 'smpte', true)}`, 'info', 1800);
    }
    updateRangeBtnUi();
    updateTimecodeUi();
  });

  document.getElementById('composerRangeBtn')?.addEventListener('click', () => {
    if (state.inPoint != null && state.outPoint != null && state.outPoint > state.inPoint) {
      state.composerLockedTime = state.inPoint;
      state.composerEndTime = state.outPoint;
    } else if (state.composerEndTime != null) {
      state.composerEndTime = null;
    } else {
      const start = state.composerLockedTime ?? state.currentTime;
      state.composerLockedTime = start;
      state.composerEndTime = Math.min(state.duration || start + 2, start + 2);
    }
    updateRangeBtnUi();
    updateTimecodeUi();
  });

  document.getElementById('composerDrawBtn')?.addEventListener('click', () => {
    pause();
    state.composerLockedTime = state.currentTime;
    setTool(state.tool === 'cursor' ? 'pencil' : state.tool);
    updateTimecodeUi();
    showToast(
      state.playbackMode === 'proxy'
        ? 'Drawing over player — switch back to Cursor (V) when you want to play/seek the video.'
        : 'Draw directly on the paused frame — strokes attach automatically.',
      'info',
      2800
    );
  });

  document.getElementById('commentComposerForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitComment();
  });

  document.getElementById('syncStatusBtn')?.addEventListener('click', () => {
    if (state.guestMode) {
      if (state.guestSession?.mode === 'relay') {
        pollOnce();
        showToast('Checked for new comments.', 'info', 1600);
      } else {
        showToast('Snapshot view — click "Copy Reply Link" after adding comments to share back.', 'info', 3200);
      }
      return;
    }
    saveReviewNow(true);
  });

  document.getElementById('prevCommentBtn')?.addEventListener('click', () => jumpRelativeComment(-1));
  document.getElementById('nextCommentBtn')?.addEventListener('click', () => jumpRelativeComment(1));

  document.getElementById('guestCopyReplyBtn')?.addEventListener('click', async () => {
    const url = await buildShareUrl({ includeTimestamp: false, forceSnapshot: true });
    try {
      await navigator.clipboard.writeText(url);
      showToast('Copied updated link containing your comments & drawings!', 'success', 3400);
    } catch {
      prompt('Copy reply link with your comments:', url);
    }
  });

  on('comment:jump', (id) => jumpToComment(id));
  on('review:metaChanged', () => {
    renderCommentsList();
    renderTimelineMarkers();
    if (!state.guestMode) scheduleReviewSave();
  });
  on('player:time', () => highlightActiveCommentCard());
}

function updateRangeBtnUi() {
  const btn = document.getElementById('composerRangeBtn');
  if (!btn) return;
  if (state.composerEndTime != null) {
    btn.classList.add('active');
    btn.textContent = '× Range';
  } else {
    btn.classList.remove('active');
    btn.textContent = '+ Range';
  }
}

function syncStatusDropdownUi() {
  const statusSel = document.getElementById('assetStatusSelect');
  if (!statusSel) return;
  statusSel.value = state.reviewStatus;
  statusSel.dataset.status = state.reviewStatus;
  statusSel.disabled = Boolean(state.guestMode);
}

export function renderGuestBanner() {
  const banner = document.getElementById('guestModeBanner');
  const txt = document.getElementById('guestBannerText');
  const replyBtn = document.getElementById('guestCopyReplyBtn');
  const compForm = document.getElementById('commentComposerForm');
  const nameInput = document.getElementById('reviewerNameInput');

  if (!banner || !txt) return;

  if (!state.guestMode) {
    banner.classList.add('hidden');
    compForm?.classList.remove('hidden');
    return;
  }

  const gs = state.guestSession;
  if (nameInput && (!localStorage.getItem(STORAGE_KEYS.reviewerName) || nameInput.value === 'Director')) {
    nameInput.placeholder = 'Your name';
    if (nameInput.value === 'Director') {
      nameInput.value = '';
      state.reviewerName = 'Guest';
    }
  }

  if (gs?.mode === 'relay') {
    if (gs.allowPublicComments === false) {
      banner.className = 'guest-banner amber';
      txt.textContent = 'View-only shared review — public commenting is disabled by the owner.';
      replyBtn?.classList.add('hidden');
      compForm?.classList.add('hidden');
    } else {
      banner.className = 'guest-banner live';
      txt.textContent = 'Live public review · No login needed — comments sync automatically for everyone.';
      replyBtn?.classList.add('hidden');
      compForm?.classList.remove('hidden');
    }
  } else {
    banner.className = 'guest-banner amber';
    txt.textContent = gs?.hasLocalDrafts
      ? 'Snapshot mode · Copy your updated reply link to send new comments back.'
      : 'Shared snapshot · Viewing all comments. Add notes & click "Copy Reply Link" to send back.';
    replyBtn?.classList.toggle('hidden', !gs?.hasLocalDrafts);
    compForm?.classList.toggle('hidden', gs?.allowPublicComments === false);
  }
}

export async function loadReviewForAsset(asset, { preferredReviewId = null, preloadedGuestReview = null } = {}) {
  clearTimeout(syncTimer);
  stopLiveSync();
  openReplyId = null;
  state.activeCommentId = null;
  state.pinnedViewCommentId = null;
  state.composerLockedTime = null;
  state.composerEndTime = null;
  state.driveReviewFileId = preferredReviewId || null;
  state.reviewUpdatedAt = null;
  state.localDeletedIds = new Set();
  state.shareConfig = { enabled: false, token: '', allowPublicComments: true };
  resetDraftSilent();
  updateRangeBtnUi();

  // Guest mode (zero-login public review link)
  if (state.guestMode) {
    if (preloadedGuestReview) {
      applyReviewData(preloadedGuestReview);
      if (preloadedGuestReview.duration > 0) {
        state.duration = Number(preloadedGuestReview.duration);
        asset.durationMs = Math.round(state.duration * 1000);
      }
      if (preloadedGuestReview.width > 0) asset.width = Number(preloadedGuestReview.width);
      if (preloadedGuestReview.height > 0) asset.height = Number(preloadedGuestReview.height);
      if (preloadedGuestReview.size > 0) asset.size = Number(preloadedGuestReview.size);
      if (preloadedGuestReview.fileName) asset.name = preloadedGuestReview.fileName;
      if (Array.isArray(preloadedGuestReview.companions) && preloadedGuestReview.companions.length) {
        state.companionRenditions = preloadedGuestReview.companions;
        renderQualitySelector();
      }
      updateAssetBadges(asset);
      updateTimecodeUi();
      renderTimelineMarkers();
    } else {
      applyReviewData(null);
    }

    if (state.guestSession?.mode === 'relay') {
      setSyncUi('live');
      startLiveSync();
    } else {
      setSyncUi('snapshot');
    }
    renderGuestBanner();
    return;
  }

  renderGuestBanner();

  // 1. Load local cache (or seed demo data on first visit)
  let review = loadLocalReview(asset.id);
  if (!review && asset.source === 'demo' && DEMO_REVIEWS[asset.id]) {
    review = JSON.parse(JSON.stringify(DEMO_REVIEWS[asset.id]));
  }
  applyReviewData(review);
  setSyncUi(asset.source === 'drive' && isSignedIn() ? 'idle' : 'local');

  // 2. If Google Drive asset and signed in, load DriveFrame_Reviews/review_<fileId>.json
  if (asset.source === 'drive' && isSignedIn()) {
    setSyncUi('loading');
    const cloud = await loadReviewFromDrive(asset.id, preferredReviewId);
    if (state.asset?.id !== asset.id) return;
    if (cloud) {
      state.driveReviewFileId = cloud.driveFileId;
      if (cloud.review) {
        // Merge safely if snapshot hash/local had comments not yet in Drive
        const baseReview = JSON.parse(JSON.stringify(cloud.review));
        if (review?.comments?.length) {
          const cloudTs = new Date(cloud.review.updatedAt || 0).getTime();
          const localTs = new Date(review.updatedAt || 0).getTime();
          if (localTs > cloudTs) {
            const { merged } = mergeReviewComments(review.comments, cloud.review.comments || [], new Set(), false);
            baseReview.comments = merged;
          }
        }
        applyReviewData(baseReview);
        saveLocalReview(asset, baseReview);
        setSyncUi(state.shareConfig?.enabled ? 'live' : 'synced');
        if (state.shareConfig?.enabled) startLiveSync();
      } else {
        setSyncUi('ready');
      }
    } else {
      setSyncUi('local');
    }
  }
}

export function applyReviewData(review) {
  state.reviewStatus = review?.status || 'needs_review';
  state.comments = Array.isArray(review?.comments) ? review.comments : [];
  state.reviewUpdatedAt = review?.updatedAt || null;
  if (review?.share && typeof review.share === 'object') {
    state.shareConfig = {
      enabled: Boolean(review.share.enabled),
      token: String(review.share.token || ''),
      allowPublicComments: review.share.allowPublicComments !== false,
    };
  }
  if (review?.fps) {
    state.fps = Number(review.fps) || state.fps;
    const fpsSel = document.getElementById('fpsSelect');
    if (fpsSel) fpsSel.value = String(state.fps);
  }
  syncStatusDropdownUi();
  renderCommentsList();
  renderTimelineMarkers();
  renderAnnotations();
}

export function buildReviewPayload() {
  const now = new Date().toISOString();
  const companions = (state.companionRenditions || []).slice(0, 6).map((c) => ({
    id: c.id,
    name: c.name || '',
    size: Number(c.size) || 0,
    mimeType: c.mimeType || 'video/mp4',
    width: Number(c.width) || 0,
    height: Number(c.height) || 0,
    durationMs: Number(c.durationMs) || 0,
    label: c.label || '',
    resourceKey: c.resourceKey || null,
  }));
  const stackInfo = state.asset?.id ? getStackForAsset(state.asset.id) : null;
  const versionStack =
    stackInfo && stackInfo.versions.length > 1
      ? stackInfo.versions.slice(0, 20).map((v) => ({
          versionNum: v.versionNum,
          id: v.id,
          name: v.name || '',
          source: v.source || 'drive',
          size: Number(v.size) || 0,
          width: Number(v.width) || 0,
          height: Number(v.height) || 0,
          durationMs: Number(v.durationMs) || 0,
          mimeType: v.mimeType || 'video/mp4',
          note: v.note || '',
          addedAt: v.addedAt || now,
        }))
      : [];
  return {
    version: 1,
    app: 'DriveFrame',
    fileId: state.asset?.id || '',
    fileName: state.asset?.name || '',
    mimeType: state.asset?.mimeType || 'video/mp4',
    size: Number(state.asset?.size) || 0,
    width: Number(state.asset?.width) || 0,
    height: Number(state.asset?.height) || 0,
    duration: Number((state.duration || (state.asset?.durationMs || 0) / 1000).toFixed(3)) || 0,
    fps: state.fps,
    status: state.reviewStatus,
    updatedAt: now,
    share: {
      enabled: Boolean(state.shareConfig?.enabled),
      token: String(state.shareConfig?.token || ''),
      allowPublicComments: state.shareConfig?.allowPublicComments !== false,
    },
    companions,
    versionStack,
    comments: state.comments,
  };
}

export function scheduleReviewSave() {
  if (!state.asset || state.guestMode) return;
  const payload = buildReviewPayload();
  saveLocalReview(state.asset, payload);

  if (state.asset.source === 'drive' && isSignedIn()) {
    setSyncUi('saving');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => saveReviewNow(false), 950);
  } else {
    setSyncUi('local');
  }
}

export async function saveReviewNow(manualToast = false) {
  if (!state.asset || state.guestMode) return;
  clearTimeout(syncTimer);

  if (state.asset.source !== 'drive' || !isSignedIn()) {
    saveLocalReview(state.asset, buildReviewPayload());
    setSyncUi('local');
    if (manualToast) {
      showToast('Saved locally in browser. Connect Google Drive to auto-sync to DriveFrame_Reviews/.', 'info');
    }
    return;
  }

  setSyncUi('saving');
  try {
    // Pre-save merge on shared videos so owner writes never overwrite concurrent guest comments!
    if (state.shareConfig?.enabled && state.driveReviewFileId) {
      const latest = await loadReviewFromDrive(state.asset.id, state.driveReviewFileId);
      if (latest?.review?.comments && latest.review.updatedAt !== state.reviewUpdatedAt) {
        const { merged } = mergeReviewComments(
          state.comments,
          latest.review.comments,
          state.localDeletedIds,
          false
        );
        state.comments = merged;
        renderCommentsList();
        renderTimelineMarkers();
      }
    }

    const payload = buildReviewPayload();
    saveLocalReview(state.asset, payload);

    const id = await saveReviewToDrive(state.asset.id, payload, state.driveReviewFileId);
    if (id) state.driveReviewFileId = id;
    state.lastSyncedAt = payload.updatedAt;
    noteLocalSaveTimestamp(payload.updatedAt);
    state.localDeletedIds.clear();
    setSyncUi(state.shareConfig?.enabled ? 'live' : 'synced');
    if (manualToast) showToast('Synced to Google Drive (DriveFrame_Reviews/).', 'success');
  } catch (err) {
    console.error('Drive sync failed:', err);
    setSyncUi('error');
    if (manualToast) showToast(`Drive sync failed: ${err.message}`, 'error');
  }
}

export function setSyncUi(mode) {
  state.syncState = mode;
  const btn = document.getElementById('syncStatusBtn');
  const txt = document.getElementById('syncStatusText');
  if (!btn || !txt) return;
  btn.style.color = '';
  if (mode === 'live') {
    btn.className = 'sync-indicator live-pill hide-sm';
    txt.textContent = 'Live';
    btn.title = 'Live comment sync active (adaptive 5–30s polling, pauses when tab is hidden)';
  } else if (mode === 'synced') {
    btn.className = 'sync-indicator synced hide-sm';
    txt.textContent = 'Synced';
  } else if (mode === 'saving') {
    btn.className = 'sync-indicator uhd hide-sm';
    txt.textContent = 'Syncing…';
  } else if (mode === 'loading') {
    btn.className = 'sync-indicator hide-sm';
    txt.textContent = 'Loading…';
  } else if (mode === 'ready') {
    btn.className = 'sync-indicator fhd hide-sm';
    txt.textContent = 'Auto-Sync';
  } else if (mode === 'snapshot') {
    btn.className = 'sync-indicator uhd hide-sm';
    txt.textContent = 'Snapshot';
  } else if (mode === 'error') {
    btn.className = 'sync-indicator hide-sm';
    btn.style.color = 'var(--crimson-bright)';
    txt.textContent = 'Sync retry';
  } else {
    btn.className = 'sync-indicator hide-sm';
    txt.textContent = 'Saved';
  }
}

async function submitComment() {
  const inp = document.getElementById('composerInput');
  const tagSel = document.getElementById('composerTagSelect');
  const nameInput = document.getElementById('reviewerNameInput');
  const submitBtn = document.getElementById('composerSubmitBtn');
  const text = (inp?.value || '').trim();
  const hasDrawings = state.draftShapes.length > 0;

  if (!text && !hasDrawings) {
    inp?.focus();
    return;
  }

  // In proxy/guest mode, parse editable MM:SS input if present
  if (state.playbackMode === 'proxy') {
    const tcInp = document.getElementById('composerTcInput');
    const parsed = parseTimecodeInput(tcInp?.value || '', state.fps);
    if (parsed != null) {
      state.composerLockedTime = parsed;
      state.currentTime = parsed;
    }
  }

  const authorRaw = (nameInput?.value || '').trim();
  const author = authorRaw || (state.guestMode ? 'Guest' : state.reviewerName || state.user?.name || 'Reviewer');
  if (authorRaw) {
    state.reviewerName = authorRaw;
    localStorage.setItem(STORAGE_KEYS.reviewerName, authorRaw);
  }

  const t = state.composerLockedTime != null ? state.composerLockedTime : state.currentTime;
  const endT =
    state.composerEndTime != null && state.composerEndTime > t ? Number(state.composerEndTime.toFixed(4)) : null;

  const comment = {
    id: uid(state.guestMode ? 'cm_g' : 'cm'),
    time: Number(t.toFixed(4)),
    endTime: endT,
    frame: timeToFrame(t, state.fps),
    author,
    isGuest: Boolean(state.guestMode),
    tag: tagSel?.value || (hasDrawings ? 'fix' : 'note'),
    text: text || 'See frame annotation.',
    createdAt: new Date().toISOString(),
    resolved: false,
    replies: [],
    annotations: hasDrawings ? JSON.parse(JSON.stringify(state.draftShapes)) : [],
  };

  // Guest live relay POST
  if (state.guestMode && state.guestSession?.mode === 'relay') {
    const gs = state.guestSession;
    if (gs.allowPublicComments === false) {
      showToast('Public commenting is disabled on this link.', 'warn');
      return;
    }
    if (submitBtn) submitBtn.disabled = true;
    setSyncUi('saving');
    try {
      const resp = await postPublicActionViaRelay({
        relayUrl: gs.relayUrl,
        fileId: gs.fileId,
        reviewId: gs.reviewId || '',
        shareToken: gs.shareToken,
        action: 'add_comment',
        payload: comment,
      });
      if (resp.reviewId) gs.reviewId = resp.reviewId;
      if (resp.review) {
        state.comments = resp.review.comments || [...state.comments, comment];
        state.reviewUpdatedAt = resp.review.updatedAt || comment.createdAt;
      } else {
        state.comments.push(comment);
      }
      state.activeCommentId = comment.id;
      state.pinnedViewCommentId = hasDrawings ? comment.id : null;
      state.composerLockedTime = null;
      state.composerEndTime = null;
      if (inp) inp.value = '';
      resetDraftSilent();
      updateRangeBtnUi();
      updateTimecodeUi();
      renderCommentsList();
      renderTimelineMarkers();
      renderAnnotations();
      setSyncUi('live');
      showToast('Comment posted live for everyone!', 'success', 2200);
      requestAnimationFrame(() => {
        document.querySelector(`.comment-card[data-id="${comment.id}"]`)?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      });
    } catch (err) {
      setSyncUi('error');
      showToast(`Could not post comment: ${err.message}`, 'error', 4500);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
    return;
  }

  // Standard owner mode (or guest snapshot draft mode)
  state.comments.push(comment);
  state.activeCommentId = comment.id;
  state.pinnedViewCommentId = hasDrawings ? comment.id : null;
  state.composerLockedTime = null;
  state.composerEndTime = null;

  if (inp) inp.value = '';
  resetDraftSilent();
  updateRangeBtnUi();
  updateTimecodeUi();
  renderCommentsList();
  renderTimelineMarkers();
  renderAnnotations();

  if (state.guestMode && state.guestSession) {
    state.guestSession.hasLocalDrafts = true;
    saveLocalReview(state.asset, buildReviewPayload());
    renderGuestBanner();
    showToast('Added! Click "Copy Reply Link" above the comments to share your feedback back.', 'info', 3800);
  } else {
    scheduleReviewSave();
  }

  requestAnimationFrame(() => {
    document.querySelector(`.comment-card[data-id="${comment.id}"]`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
  });
}

export function jumpToComment(id) {
  const c = state.comments.find((x) => x.id === id);
  if (!c) return;
  state.activeCommentId = c.id;
  state.pinnedViewCommentId = c.annotations?.length ? c.id : null;
  seekTo(c.time, { pauseFirst: true });
  renderAnnotations();
  renderTimelineMarkers();
  highlightActiveCommentCard(true);
  if (state.playbackMode === 'proxy') {
    const tcInp = document.getElementById('composerTcInput');
    if (tcInp) tcInp.value = formatMmSs(c.time);
    if (c.annotations?.length) {
      showToast(`Showing drawing @ ${formatMmSs(c.time)} — seek video player to match frame.`, 'info', 2400);
    }
  }
}

export function jumpRelativeComment(dir) {
  if (!state.comments.length) return;
  const sorted = [...state.comments].sort((a, b) => a.time - b.time);
  const t = state.currentTime;
  let target;
  if (dir > 0) {
    target = sorted.find((c) => c.time > t + 0.08) || sorted[0];
  } else {
    const prevs = sorted.filter((c) => c.time < t - 0.08);
    target = prevs.length ? prevs[prevs.length - 1] : sorted[sorted.length - 1];
  }
  if (target) jumpToComment(target.id);
}

function getFilteredComments() {
  const q = state.commentSearch.trim().toLowerCase();
  let list = state.comments.filter((c) => {
    if (state.commentFilter === 'open' && c.resolved) return false;
    if (state.commentFilter === 'resolved' && !c.resolved) return false;
    if (state.commentFilter === 'drawings' && !c.annotations?.length) return false;
    if (state.commentFilter === 'fix' && c.tag !== 'fix') return false;
    if (q) {
      const hay = `${c.text} ${c.author} ${c.tag} ${(c.replies || []).map((r) => r.text).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.commentSort === 'timecode') {
    list.sort((a, b) => a.time - b.time || new Date(a.createdAt) - new Date(b.createdAt));
  } else if (state.commentSort === 'newest') {
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  } else {
    list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }
  return list;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderCommentsList() {
  lastHighlightedCommentId = '__init__';
  const container = document.getElementById('commentsList');
  const badge = document.getElementById('commentCountBadge');
  if (!container) return;

  const openCount = state.comments.filter((c) => !c.resolved).length;
  if (badge) {
    badge.textContent =
      state.comments.length > 0 ? `${openCount} open · ${state.comments.length}` : '0';
  }

  const list = getFilteredComments();
  if (!list.length) {
    container.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <h3>${state.comments.length ? 'No matching feedback' : 'No comments yet'}</h3>
        <p>${
          state.comments.length
            ? 'Clear or switch the filter above to see all timecoded notes.'
            : 'Pause on any frame, pick a drawing tool to mark mistakes directly over the video, and leave timestamped feedback below.'
        }</p>
      </div>`;
    return;
  }

  const readOnlyGuest = Boolean(state.guestMode && state.guestSession?.allowPublicComments === false);
  container.innerHTML = '';

  for (const c of list) {
    const meta = TAG_META[c.tag] || TAG_META.note;
    const tcStr = formatTimecode(c.time, state.fps, 'smpte', true);
    const rangeStr = c.endTime != null ? ` → ${formatTimecode(c.endTime, state.fps, 'smpte', true)}` : '';
    const annCount = c.annotations?.length || 0;
    const canDelete = !state.guestMode;

    const card = document.createElement('article');
    card.className = `comment-card${c.resolved ? ' resolved' : ''}${state.activeCommentId === c.id ? ' active' : ''}`;
    card.dataset.id = c.id;

    card.innerHTML = `
      <div class="comment-card-head">
        <span class="avatar avatar-sm">${escapeHtml(getInitials(c.author))}</span>
        <span class="comment-author">${escapeHtml(c.author)}</span>
        ${c.isGuest ? `<span class="guest-chip">Guest</span>` : ''}
        <span class="comment-ago">${escapeHtml(formatRelativeTime(c.createdAt))}</span>
      </div>
      <div class="comment-meta-row">
        <span class="tc-pill" title="Frame ${c.frame}">${escapeHtml(tcStr + rangeStr)}</span>
        <span class="tag-pill ${meta.cls}">${escapeHtml(meta.label)}</span>
        ${annCount ? `<span class="drawing-pill">✎ ${annCount}</span>` : ''}
      </div>
      <div class="comment-body">${escapeHtml(c.text)}</div>
      ${
        annCount
          ? `<div class="comment-drawing-preview" title="Click to view annotation at exact frame">
               ${buildAnnotationMiniSvg(c.annotations)}
               <span>${annCount} vector mark${annCount === 1 ? '' : 's'} · F${c.frame}</span>
             </div>`
          : ''
      }
      ${
        c.replies?.length
          ? `<div class="replies-stack">
               ${c.replies
                 .map(
                   (r) =>
                     `<div class="reply-item"><strong>${escapeHtml(r.author)}</strong>${escapeHtml(r.text)}</div>`
                 )
                 .join('')}
             </div>`
          : ''
      }
      ${
        !readOnlyGuest
          ? `<div class="comment-actions">
               <button type="button" class="comment-action-btn ${c.resolved ? 'resolved-btn' : ''}" data-act="resolve">
                 ${c.resolved ? '✓ Resolved' : '○ Resolve'}
               </button>
               <button type="button" class="comment-action-btn" data-act="reply">Reply</button>
               ${
                 annCount
                   ? `<button type="button" class="comment-action-btn" data-act="edit-draw" title="Copy marks to draft to modify">Edit Marks</button>`
                   : ''
               }
               ${
                 canDelete
                   ? `<button type="button" class="comment-action-btn" data-act="delete" style="margin-left:auto;" title="Delete comment">Delete</button>`
                   : ''
               }
             </div>`
          : ''
      }
      ${
        openReplyId === c.id && !readOnlyGuest
          ? `<div class="reply-box">
               <input type="text" class="input" placeholder="Write a reply… (Enter)" data-reply-input="${c.id}" />
               <button type="button" class="btn btn-primary btn-sm" data-reply-send="${c.id}">Send</button>
             </div>`
          : ''
      }
    `;

    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input')) return;
      jumpToComment(c.id);
    });

    card.querySelector('[data-act="resolve"]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const nextResolved = !c.resolved;
      c.resolved = nextResolved;
      renderCommentsList();
      renderTimelineMarkers();

      if (state.guestMode && state.guestSession?.mode === 'relay') {
        try {
          const resp = await postPublicActionViaRelay({
            relayUrl: state.guestSession.relayUrl,
            fileId: state.guestSession.fileId,
            reviewId: state.guestSession.reviewId || '',
            shareToken: state.guestSession.shareToken,
            action: 'toggle_resolve',
            payload: { commentId: c.id, resolved: nextResolved },
          });
          if (resp.review?.updatedAt) state.reviewUpdatedAt = resp.review.updatedAt;
        } catch (err) {
          c.resolved = !nextResolved;
          renderCommentsList();
          renderTimelineMarkers();
          showToast(`Could not update status: ${err.message}`, 'error');
        }
      } else if (state.guestMode && state.guestSession) {
        state.guestSession.hasLocalDrafts = true;
        renderGuestBanner();
      } else {
        scheduleReviewSave();
      }
    });

    card.querySelector('[data-act="reply"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openReplyId = openReplyId === c.id ? null : c.id;
      renderCommentsList();
      if (openReplyId === c.id) {
        requestAnimationFrame(() => container.querySelector(`[data-reply-input="${c.id}"]`)?.focus());
      }
    });

    card.querySelector('[data-act="edit-draw"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      jumpToComment(c.id);
      state.draftShapes = JSON.parse(JSON.stringify(c.annotations || []));
      state.pinnedViewCommentId = null;
      state.composerLockedTime = c.time;
      setTool('cursor');
      updateDraftUi();
      updateTimecodeUi();
      renderAnnotations();
      showToast('Copied strokes to active draft canvas.', 'info', 2200);
    });

    card.querySelector('[data-act="delete"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      state.localDeletedIds.add(c.id);
      state.comments = state.comments.filter((x) => x.id !== c.id);
      if (state.activeCommentId === c.id) state.activeCommentId = null;
      if (state.pinnedViewCommentId === c.id) state.pinnedViewCommentId = null;
      renderCommentsList();
      renderTimelineMarkers();
      renderAnnotations();
      scheduleReviewSave();
    });

    const rInput = card.querySelector(`[data-reply-input="${c.id}"]`);
    const rSend = card.querySelector(`[data-reply-send="${c.id}"]`);
    const sendReply = async () => {
      const val = (rInput?.value || '').trim();
      if (!val) return;
      const nameVal = (document.getElementById('reviewerNameInput')?.value || '').trim();
      const author = nameVal || (state.guestMode ? 'Guest' : state.reviewerName || state.user?.name || 'Reviewer');
      const replyObj = {
        id: uid(state.guestMode ? 'rp_g' : 'rp'),
        author,
        isGuest: Boolean(state.guestMode),
        text: val,
        createdAt: new Date().toISOString(),
      };

      if (state.guestMode && state.guestSession?.mode === 'relay') {
        if (rSend) rSend.disabled = true;
        try {
          const resp = await postPublicActionViaRelay({
            relayUrl: state.guestSession.relayUrl,
            fileId: state.guestSession.fileId,
            reviewId: state.guestSession.reviewId || '',
            shareToken: state.guestSession.shareToken,
            action: 'add_reply',
            payload: { commentId: c.id, ...replyObj },
          });
          if (resp.review) {
            state.comments = resp.review.comments || state.comments;
            state.reviewUpdatedAt = resp.review.updatedAt || replyObj.createdAt;
          }
          openReplyId = null;
          renderCommentsList();
          showToast('Reply posted live!', 'success', 1800);
        } catch (err) {
          showToast(`Reply failed: ${err.message}`, 'error');
        } finally {
          if (rSend) rSend.disabled = false;
        }
        return;
      }

      if (!c.replies) c.replies = [];
      c.replies.push(replyObj);
      openReplyId = null;
      renderCommentsList();
      if (state.guestMode && state.guestSession) {
        state.guestSession.hasLocalDrafts = true;
        renderGuestBanner();
      } else {
        scheduleReviewSave();
      }
    };
    rSend?.addEventListener('click', (e) => {
      e.stopPropagation();
      sendReply();
    });
    rInput?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') sendReply();
      else if (e.key === 'Escape') {
        openReplyId = null;
        renderCommentsList();
      }
    });

    container.appendChild(card);
  }
}

let lastHighlightedCommentId = '__init__';

function highlightActiveCommentCard(scrollIntoView = false) {
  const t = state.currentTime;
  let activeId = state.pinnedViewCommentId;
  if (!activeId && state.comments.length) {
    const near = state.comments.find((c) => {
      if (c.endTime != null && c.endTime > c.time) return t >= c.time - 0.1 && t <= c.endTime + 0.1;
      return Math.abs(c.time - t) <= 0.35;
    });
    activeId = near?.id || null;
  }
  state.activeCommentId = activeId;
  if (activeId === lastHighlightedCommentId && !scrollIntoView) return;
  lastHighlightedCommentId = activeId;

  document.querySelectorAll('#commentsList .comment-card').forEach((el) => {
    const isAct = el.dataset.id === activeId;
    el.classList.toggle('active', isAct);
    if (isAct && scrollIntoView) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
  document.querySelectorAll('#timelineMarkersLane .timeline-marker-pin').forEach((el) => {
    el.classList.toggle('active', el.dataset.commentId === activeId);
  });
}
