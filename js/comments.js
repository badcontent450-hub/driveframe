/**
 * Timestamped Feedback Sidebar, Composer, Threading & Google Drive Auto-Sync
 */

import {
  state,
  on,
  emit,
  uid,
  TAG_META,
  STORAGE_KEYS,
  loadLocalReview,
  saveLocalReview,
  showToast,
} from './state.js';
import { formatTimecode, timeToFrame, formatRelativeTime, getInitials } from './timecode.js';
import { buildAnnotationMiniSvg, renderAnnotations, resetDraftSilent, setTool, updateDraftUi } from './annotations.js';
import { renderTimelineMarkers, seekTo, pause, updateTimecodeUi } from './player.js';
import { isSignedIn, loadReviewFromDrive, saveReviewToDrive } from './driveApi.js';
import { DEMO_REVIEWS } from './demoData.js';

let syncTimer = null;
let openReplyId = null;

export function initComments() {
  // Restore reviewer name
  const savedName = localStorage.getItem(STORAGE_KEYS.reviewerName);
  if (savedName) state.reviewerName = savedName;
  const nameInput = document.getElementById('reviewerNameInput');
  if (nameInput) {
    nameInput.value = state.reviewerName;
    nameInput.addEventListener('input', () => {
      state.reviewerName = nameInput.value.trim() || 'Reviewer';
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
    state.reviewStatus = statusSel.value;
    statusSel.dataset.status = statusSel.value;
    scheduleReviewSave();
  });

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
    showToast('Draw directly on the paused frame — strokes attach automatically.', 'info', 2400);
  });

  document.getElementById('commentComposerForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitComment();
  });

  document.getElementById('syncStatusBtn')?.addEventListener('click', () => {
    saveReviewNow(true);
  });

  document.getElementById('prevCommentBtn')?.addEventListener('click', () => jumpRelativeComment(-1));
  document.getElementById('nextCommentBtn')?.addEventListener('click', () => jumpRelativeComment(1));

  on('comment:jump', (id) => jumpToComment(id));
  on('review:metaChanged', () => {
    renderCommentsList();
    renderTimelineMarkers();
    scheduleReviewSave();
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

export async function loadReviewForAsset(asset) {
  clearTimeout(syncTimer);
  openReplyId = null;
  state.activeCommentId = null;
  state.pinnedViewCommentId = null;
  state.composerLockedTime = null;
  state.composerEndTime = null;
  state.driveReviewFileId = null;
  resetDraftSilent();
  updateRangeBtnUi();

  // 1. Load local cache (or seed demo data on first visit)
  let review = loadLocalReview(asset.id);
  if (!review && asset.source === 'demo' && DEMO_REVIEWS[asset.id]) {
    review = JSON.parse(JSON.stringify(DEMO_REVIEWS[asset.id]));
  }
  applyReviewData(review);
  setSyncUi(asset.source === 'drive' && isSignedIn() ? 'idle' : 'local');

  // 2. If Google Drive asset and signed in, check DriveFrame_Reviews/review_<fileId>.json
  if (asset.source === 'drive' && isSignedIn()) {
    setSyncUi('loading');
    const cloud = await loadReviewFromDrive(asset.id);
    if (state.asset?.id !== asset.id) return; // user navigated away
    if (cloud) {
      state.driveReviewFileId = cloud.driveFileId;
      if (cloud.review) {
        const cloudTs = new Date(cloud.review.updatedAt || 0).getTime();
        const localTs = new Date(review?.updatedAt || 0).getTime();
        if (cloudTs >= localTs || !review) {
          applyReviewData(cloud.review);
          saveLocalReview(asset, cloud.review);
        }
        setSyncUi('synced');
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
  if (review?.fps) {
    state.fps = Number(review.fps) || state.fps;
    const fpsSel = document.getElementById('fpsSelect');
    if (fpsSel) fpsSel.value = String(state.fps);
  }
  const statusSel = document.getElementById('assetStatusSelect');
  if (statusSel) {
    statusSel.value = state.reviewStatus;
    statusSel.dataset.status = state.reviewStatus;
  }
  renderCommentsList();
  renderTimelineMarkers();
  renderAnnotations();
}

export function buildReviewPayload() {
  return {
    version: 1,
    app: 'DriveFrame',
    fileId: state.asset?.id || '',
    fileName: state.asset?.name || '',
    fps: state.fps,
    status: state.reviewStatus,
    updatedAt: new Date().toISOString(),
    comments: state.comments,
  };
}

export function scheduleReviewSave() {
  if (!state.asset) return;
  const payload = buildReviewPayload();
  saveLocalReview(state.asset, payload);

  if (state.asset.source === 'drive' && isSignedIn()) {
    setSyncUi('saving');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => saveReviewNow(false), 1100);
  } else {
    setSyncUi('local');
  }
}

export async function saveReviewNow(manualToast = false) {
  if (!state.asset) return;
  clearTimeout(syncTimer);
  const payload = buildReviewPayload();
  saveLocalReview(state.asset, payload);

  if (state.asset.source !== 'drive' || !isSignedIn()) {
    setSyncUi('local');
    if (manualToast) {
      showToast('Saved locally in browser. Connect Google Drive to auto-sync sidecar JSON to DriveFrame_Reviews/.', 'info');
    }
    return;
  }

  setSyncUi('saving');
  try {
    const id = await saveReviewToDrive(state.asset.id, payload, state.driveReviewFileId);
    if (id) state.driveReviewFileId = id;
    state.lastSyncedAt = new Date().toISOString();
    setSyncUi('synced');
    if (manualToast) showToast('Synced to Google Drive (DriveFrame_Reviews/).', 'success');
  } catch (err) {
    console.error('Drive sync failed:', err);
    setSyncUi('error');
    if (manualToast) showToast(`Drive sync failed: ${err.message}`, 'error');
  }
}

function setSyncUi(mode) {
  state.syncState = mode;
  const btn = document.getElementById('syncStatusBtn');
  const txt = document.getElementById('syncStatusText');
  if (!btn || !txt) return;
  if (mode === 'synced') {
    btn.className = 'spec-pill synced hide-sm';
    txt.textContent = 'Synced to Drive';
  } else if (mode === 'saving') {
    btn.className = 'spec-pill uhd hide-sm';
    txt.textContent = 'Syncing…';
  } else if (mode === 'loading') {
    btn.className = 'spec-pill hide-sm';
    txt.textContent = 'Loading notes…';
  } else if (mode === 'ready') {
    btn.className = 'spec-pill fhd hide-sm';
    txt.textContent = 'Drive Auto-Sync';
  } else if (mode === 'error') {
    btn.className = 'spec-pill hide-sm';
    btn.style.color = 'var(--crimson-bright)';
    txt.textContent = 'Sync retry';
  } else {
    btn.className = 'spec-pill hide-sm';
    btn.style.color = '';
    txt.textContent = 'Saved Locally';
  }
}

function submitComment() {
  const inp = document.getElementById('composerInput');
  const tagSel = document.getElementById('composerTagSelect');
  const text = (inp?.value || '').trim();
  const hasDrawings = state.draftShapes.length > 0;

  if (!text && !hasDrawings) {
    inp?.focus();
    return;
  }

  const t = state.composerLockedTime != null ? state.composerLockedTime : state.currentTime;
  const endT =
    state.composerEndTime != null && state.composerEndTime > t ? Number(state.composerEndTime.toFixed(4)) : null;

  const comment = {
    id: uid('cm'),
    time: Number(t.toFixed(4)),
    endTime: endT,
    frame: timeToFrame(t, state.fps),
    author: state.reviewerName || state.user?.name || 'Reviewer',
    tag: tagSel?.value || (hasDrawings ? 'fix' : 'note'),
    text: text || 'See frame annotation.',
    createdAt: new Date().toISOString(),
    resolved: false,
    replies: [],
    annotations: hasDrawings ? JSON.parse(JSON.stringify(state.draftShapes)) : [],
  };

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
  scheduleReviewSave();

  // Scroll the newly created comment into view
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

  container.innerHTML = '';
  for (const c of list) {
    const meta = TAG_META[c.tag] || TAG_META.note;
    const tcStr = formatTimecode(c.time, state.fps, 'smpte', true);
    const rangeStr = c.endTime != null ? ` → ${formatTimecode(c.endTime, state.fps, 'smpte', true)}` : '';
    const annCount = c.annotations?.length || 0;

    const card = document.createElement('article');
    card.className = `comment-card${c.resolved ? ' resolved' : ''}${state.activeCommentId === c.id ? ' active' : ''}`;
    card.dataset.id = c.id;

    card.innerHTML = `
      <div class="comment-card-head">
        <span class="avatar avatar-sm">${escapeHtml(getInitials(c.author))}</span>
        <span class="comment-author">${escapeHtml(c.author)}</span>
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
      <div class="comment-actions">
        <button type="button" class="comment-action-btn ${c.resolved ? 'resolved-btn' : ''}" data-act="resolve">
          ${c.resolved ? '✓ Resolved' : '○ Resolve'}
        </button>
        <button type="button" class="comment-action-btn" data-act="reply">Reply</button>
        ${
          annCount
            ? `<button type="button" class="comment-action-btn" data-act="edit-draw" title="Copy marks to draft to modify">Edit Marks</button>`
            : ''
        }
        <button type="button" class="comment-action-btn" data-act="delete" style="margin-left:auto;" title="Delete comment">Delete</button>
      </div>
      ${
        openReplyId === c.id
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

    card.querySelector('[data-act="resolve"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      c.resolved = !c.resolved;
      renderCommentsList();
      renderTimelineMarkers();
      scheduleReviewSave();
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
    const sendReply = () => {
      const val = (rInput?.value || '').trim();
      if (!val) return;
      if (!c.replies) c.replies = [];
      c.replies.push({
        id: uid('rp'),
        author: state.reviewerName || state.user?.name || 'Reviewer',
        text: val,
        createdAt: new Date().toISOString(),
      });
      openReplyId = null;
      renderCommentsList();
      scheduleReviewSave();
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

function highlightActiveCommentCard(scrollIntoView = false) {
  const t = state.currentTime;
  let activeId = state.pinnedViewCommentId;
  if (!activeId) {
    const near = state.comments.find((c) => {
      if (c.endTime != null && c.endTime > c.time) return t >= c.time - 0.1 && t <= c.endTime + 0.1;
      return Math.abs(c.time - t) <= 0.35;
    });
    activeId = near?.id || null;
  }
  state.activeCommentId = activeId;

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
