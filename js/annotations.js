/**
 * Resolution-Independent Vector Annotation & Broadcast Guides Engine
 *
 * Every shape is stored in normalized [0..1] coordinates relative to the
 * actual rendered video content frame, so drawings stay pixel-locked across
 * 16:9 / 9:16 / 4:5 / 2.39:1 letterboxing, window resize, zoom/pan, fullscreen,
 * and full-resolution 4K PNG exports.
 */

import { state, emit, uid } from './state.js';
import { formatTimecode } from './timecode.js';

let overlayBox = null;
let annCanvas = null;
let annCtx = null;
let guidesCanvas = null;
let guidesCtx = null;
let stageEl = null;
let videoEl = null;
let demoCanvas = null;

let isDrawing = false;
let activeShape = null;
let dragMoveInfo = null;
let onAutoPauseCb = null;
let onStageClickPlayToggleCb = null;
let textEditorEl = null;

const BASE_REF_WIDTH = 1280; // Stroke width scales proportionally to actual video display width

export function initAnnotations({ onAutoPause, onStageClickPlayToggle }) {
  onAutoPauseCb = onAutoPause;
  onStageClickPlayToggleCb = onStageClickPlayToggle;

  overlayBox = document.getElementById('overlayBox');
  annCanvas = document.getElementById('annotationCanvas');
  annCtx = annCanvas.getContext('2d');
  guidesCanvas = document.getElementById('guidesCanvas');
  guidesCtx = guidesCanvas.getContext('2d');
  stageEl = document.getElementById('viewportStage');
  videoEl = document.getElementById('videoEl');
  demoCanvas = document.getElementById('demoCanvas');

  bindPointerEvents();
  bindToolbarEvents();

  const ro = new ResizeObserver(() => syncOverlayGeometry());
  ro.observe(stageEl);
  window.addEventListener('resize', () => syncOverlayGeometry());
  syncOverlayGeometry();
}

/**
 * Compute exact rendered video rectangle inside the stage accounting for object-fit: contain.
 */
export function getRenderedVideoRect() {
  const sw = stageEl?.clientWidth || 1280;
  const sh = stageEl?.clientHeight || 720;

  let vw = 16;
  let vh = 9;
  if (state.playbackMode === 'demo') {
    vw = state.asset?.width || demoCanvas?.width || 16;
    vh = state.asset?.height || demoCanvas?.height || 9;
  } else if (state.playbackMode === 'proxy') {
    const top = 44;
    const bottom = 58;
    return { left: 0, top, width: sw, height: Math.max(1, sh - top - bottom) };
  } else if (videoEl?.videoWidth && videoEl?.videoHeight) {
    vw = videoEl.videoWidth;
    vh = videoEl.videoHeight;
  } else if (state.asset?.width && state.asset?.height) {
    vw = state.asset.width;
    vh = state.asset.height;
  }

  const videoRatio = vw / vh;
  const stageRatio = sw / sh;
  let width, height;
  if (videoRatio > stageRatio) {
    width = sw;
    height = sw / videoRatio;
  } else {
    height = sh;
    width = sh * videoRatio;
  }
  return {
    left: (sw - width) / 2,
    top: (sh - height) / 2,
    width: Math.max(1, width),
    height: Math.max(1, height),
  };
}

const SHAPE_TOOLS = new Set(['highlighter', 'line', 'ellipse', 'rect', 'spotlight', 'pin']);
const MAX_UNDO_STEPS = 35;
let lastRenderedSig = '';
let canvasHasInk = false;
let lastNoteChipText = '';
let lastNoteChipVisible = false;
let cachedOverlayW = 1;
let cachedOverlayH = 1;

function cloneShapes(shapes) {
  return typeof structuredClone === 'function' ? structuredClone(shapes) : JSON.parse(JSON.stringify(shapes));
}

export function releaseOverlayCanvases() {
  if (annCanvas) {
    annCanvas.width = 1;
    annCanvas.height = 1;
  }
  if (guidesCanvas) {
    guidesCanvas.width = 1;
    guidesCanvas.height = 1;
  }
  canvasHasInk = false;
  lastRenderedSig = '';
}

export function syncOverlayGeometry() {
  if (!overlayBox || !annCanvas || !guidesCanvas) return;
  if (state.view !== 'review') return;
  const rect = getRenderedVideoRect();
  overlayBox.style.left = `${rect.left}px`;
  overlayBox.style.top = `${rect.top}px`;
  overlayBox.style.width = `${rect.width}px`;
  overlayBox.style.height = `${rect.height}px`;

  // Cap backing-store DPR at 2 to cut GPU texture VRAM up to 36% on ultra-dense screens
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.max(1, Math.round(rect.width * dpr));
  const ch = Math.max(1, Math.round(rect.height * dpr));
  cachedOverlayW = cw;
  cachedOverlayH = ch;

  if (annCanvas.width !== cw || annCanvas.height !== ch) {
    annCanvas.width = cw;
    annCanvas.height = ch;
    canvasHasInk = false;
    lastRenderedSig = '';
  }

  // Keep guidesCanvas at 1x1 when guides are Off to avoid allocating an unused full-screen GPU texture
  const hasGuides = Boolean(state.guides && state.guides !== 'none');
  const gw = hasGuides ? cw : 1;
  const gh = hasGuides ? ch : 1;
  if (guidesCanvas.width !== gw || guidesCanvas.height !== gh) {
    guidesCanvas.width = gw;
    guidesCanvas.height = gh;
  }

  renderGuides();
  renderAnnotations();
}

export function syncDockCompactIndicators() {
  const shapesBtn = document.getElementById('shapesMenuBtn');
  if (shapesBtn) {
    const isShape = SHAPE_TOOLS.has(state.tool);
    shapesBtn.classList.toggle('active', isShape);
    if (isShape) {
      const activeToolSvg = document.querySelector(`#shapesPopover [data-tool="${state.tool}"] svg`);
      const iconHost = document.getElementById('shapesMenuIcon');
      if (activeToolSvg && iconHost) {
        iconHost.innerHTML = activeToolSvg.outerHTML;
      }
    }
  }
  const inkDot = document.getElementById('inkStyleDot');
  if (inkDot) {
    inkDot.style.background = state.color || '#FF3B5C';
    const px = state.strokeWidth <= 2 ? 9 : state.strokeWidth <= 4 ? 12 : state.strokeWidth <= 7 ? 15 : 17;
    inkDot.style.width = `${px}px`;
    inkDot.style.height = `${px}px`;
  }
}

export function setTool(tool) {
  closeInlineTextEditor(true);
  state.tool = tool;
  document.querySelectorAll('#annotationDock [data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  syncDockCompactIndicators();
  updateCursor();
  // In Drive proxy iframe mode, only capture pointer events when user selects a drawing tool
  if (state.playbackMode === 'proxy') {
    annCanvas.classList.toggle('interactive', tool !== 'cursor');
  } else {
    annCanvas.classList.add('interactive');
  }
  emit('tool:changed', tool);
}

function updateCursor() {
  if (!annCanvas) return;
  const t = state.tool;
  if (t === 'cursor') annCanvas.style.cursor = 'default';
  else if (t === 'text') annCanvas.style.cursor = 'text';
  else if (t === 'eraser') annCanvas.style.cursor = 'not-allowed';
  else annCanvas.style.cursor = 'crosshair';
}

export function setColor(color) {
  state.color = color;
  document.querySelectorAll('#annotationDock .swatch-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color.toLowerCase() === color.toLowerCase());
  });
  syncDockCompactIndicators();
}

export function setStrokeWidth(w) {
  state.strokeWidth = Number(w) || 4;
  document.querySelectorAll('#annotationDock .width-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.width) === state.strokeWidth);
  });
  syncDockCompactIndicators();
}

function pushUndoSnapshot() {
  state.undoStack.push(cloneShapes(state.draftShapes));
  if (state.undoStack.length > MAX_UNDO_STEPS) state.undoStack.shift();
  state.redoStack = [];
  updateDraftUi();
}

export function undoStroke() {
  if (!state.undoStack.length) return;
  state.redoStack.push(cloneShapes(state.draftShapes));
  state.draftShapes = state.undoStack.pop();
  state.selectedShapeId = null;
  updateDraftUi();
  renderAnnotations();
}

export function redoStroke() {
  if (!state.redoStack.length) return;
  state.undoStack.push(cloneShapes(state.draftShapes));
  state.draftShapes = state.redoStack.pop();
  state.selectedShapeId = null;
  updateDraftUi();
  renderAnnotations();
}

export function clearDraftShapes(saveUndo = true) {
  if (!state.draftShapes.length) return;
  if (saveUndo) pushUndoSnapshot();
  state.draftShapes = [];
  state.selectedShapeId = null;
  state.pinCounter = 1;
  updateDraftUi();
  renderAnnotations();
}

export function resetDraftSilent() {
  closeInlineTextEditor(false);
  state.draftShapes = [];
  state.undoStack = [];
  state.redoStack = [];
  state.selectedShapeId = null;
  state.pinCounter = 1;
  updateDraftUi();
  renderAnnotations();
}

export function updateDraftUi() {
  const n = state.draftShapes.length;
  const undoBtn = document.getElementById('undoDrawBtn');
  const redoBtn = document.getElementById('redoDrawBtn');
  const clearBtn = document.getElementById('clearDrawBtn');
  const hudChip = document.getElementById('hudDrawingChip');
  const hudText = document.getElementById('hudDrawingText');
  const bar = document.getElementById('composerAttachedBar');
  const barText = document.getElementById('composerAttachedText');

  if (undoBtn) undoBtn.disabled = state.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = state.redoStack.length === 0;
  if (clearBtn) clearBtn.disabled = n === 0;

  if (hudChip && hudText) {
    hudChip.classList.toggle('hidden', n === 0);
    hudText.textContent = `${n} draft mark${n === 1 ? '' : 's'} · Post comment to save`;
  }
  if (bar && barText) {
    bar.classList.toggle('hidden', n === 0);
    barText.textContent = `${n} annotation mark${n === 1 ? '' : 's'} attached to current frame`;
  }
}

function getNormalizedPoint(ev) {
  const rect = annCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width))),
    y: Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height))),
  };
}

function bindToolbarEvents() {
  document.querySelectorAll('#annotationDock [data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });
  document.querySelectorAll('#annotationDock .swatch-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setColor(btn.dataset.color);
      if (state.selectedShapeId) {
        const s = state.draftShapes.find((x) => x.id === state.selectedShapeId);
        if (s) {
          pushUndoSnapshot();
          s.color = state.color;
          renderAnnotations();
        }
      }
    });
  });
  document.querySelectorAll('#annotationDock .width-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setStrokeWidth(Number(btn.dataset.width));
      if (state.selectedShapeId) {
        const s = state.draftShapes.find((x) => x.id === state.selectedShapeId);
        if (s) {
          pushUndoSnapshot();
          s.width = state.strokeWidth;
          renderAnnotations();
        }
      }
    });
  });

  document.getElementById('undoDrawBtn')?.addEventListener('click', undoStroke);
  document.getElementById('redoDrawBtn')?.addEventListener('click', redoStroke);
  document.getElementById('clearDrawBtn')?.addEventListener('click', () => clearDraftShapes(true));
  document.getElementById('composerClearDraftBtn')?.addEventListener('click', () => clearDraftShapes(true));

  const autoBtn = document.getElementById('toggleAutoAnnBtn');
  autoBtn?.addEventListener('click', () => {
    state.autoShowAnnotations = !state.autoShowAnnotations;
    autoBtn.classList.toggle('active-amber', state.autoShowAnnotations);
    renderAnnotations();
  });

  document.getElementById('hudClearViewBtn')?.addEventListener('click', () => {
    state.pinnedViewCommentId = null;
    renderAnnotations();
  });

  document.getElementById('guidesSelect')?.addEventListener('change', (e) => {
    state.guides = e.target.value;
    renderGuides();
    emit('guides:changed', state.guides);
  });
  syncDockCompactIndicators();
}

function bindPointerEvents() {
  annCanvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    // Allow Space+drag panning to pass up to stage
    if (ev.altKey || state.isSpacePanning) return;

    const pt = getNormalizedPoint(ev);
    const tool = state.tool;

    if (tool === 'cursor') {
      const hit = hitTestShapes(state.draftShapes, pt);
      if (hit) {
        state.selectedShapeId = hit.id;
        pushUndoSnapshot();
        dragMoveInfo = { id: hit.id, startX: pt.x, startY: pt.y, orig: JSON.parse(JSON.stringify(hit)) };
        annCanvas.setPointerCapture(ev.pointerId);
        renderAnnotations();
      } else {
        state.selectedShapeId = null;
        renderAnnotations();
        if (state.zoom === 'fit') {
          onStageClickPlayToggleCb?.();
        }
      }
      return;
    }

    // Auto-pause video immediately on drawing (Frame.io signature feel)
    onAutoPauseCb?.();
    state.pinnedViewCommentId = null;

    if (tool === 'eraser') {
      const hit = hitTestShapes(state.draftShapes, pt);
      if (hit) {
        pushUndoSnapshot();
        state.draftShapes = state.draftShapes.filter((s) => s.id !== hit.id);
        updateDraftUi();
        renderAnnotations();
      }
      return;
    }

    if (tool === 'pin') {
      pushUndoSnapshot();
      const maxExisting = state.draftShapes.reduce((m, s) => (s.type === 'pin' ? Math.max(m, s.num || 0) : m), 0);
      const num = maxExisting + 1;
      state.draftShapes.push({
        id: uid('sh'),
        type: 'pin',
        color: state.color,
        width: state.strokeWidth,
        x: pt.x,
        y: pt.y,
        num,
      });
      state.pinCounter = num + 1;
      updateDraftUi();
      renderAnnotations();
      return;
    }

    if (tool === 'text') {
      openInlineTextEditor(pt);
      return;
    }

    isDrawing = true;
    annCanvas.setPointerCapture(ev.pointerId);

    if (tool === 'pencil' || tool === 'highlighter') {
      activeShape = {
        id: uid('sh'),
        type: tool,
        color: state.color,
        width: tool === 'highlighter' ? Math.max(8, state.strokeWidth * 2.4) : state.strokeWidth,
        points: [pt],
      };
    } else {
      activeShape = {
        id: uid('sh'),
        type: tool, // arrow | line | ellipse | rect | spotlight
        color: state.color,
        width: state.strokeWidth,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      };
    }
    renderAnnotations();
  });

  annCanvas.addEventListener('pointermove', (ev) => {
    const pt = getNormalizedPoint(ev);

    if (dragMoveInfo) {
      const dx = pt.x - dragMoveInfo.startX;
      const dy = pt.y - dragMoveInfo.startY;
      const target = state.draftShapes.find((s) => s.id === dragMoveInfo.id);
      if (target) {
        const o = dragMoveInfo.orig;
        if (o.points) {
          target.points = o.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
        } else if (o.x !== undefined) {
          target.x = o.x + dx;
          target.y = o.y + dy;
        } else {
          target.x1 = o.x1 + dx;
          target.y1 = o.y1 + dy;
          target.x2 = o.x2 + dx;
          target.y2 = o.y2 + dy;
        }
        renderAnnotations();
      }
      return;
    }

    if (!isDrawing || !activeShape) return;

    if (activeShape.points) {
      const last = activeShape.points[activeShape.points.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) > 0.0022) {
        activeShape.points.push(pt);
      }
    } else {
      let x2 = pt.x;
      let y2 = pt.y;
      // Hold Shift for perfect circle / square / 45° angle snap
      if (ev.shiftKey) {
        const rect = annCanvas.getBoundingClientRect();
        const aspect = rect.width / Math.max(1, rect.height);
        const dx = (x2 - activeShape.x1) * aspect;
        const dy = y2 - activeShape.y1;
        if (activeShape.type === 'rect' || activeShape.type === 'ellipse' || activeShape.type === 'spotlight') {
          const side = Math.max(Math.abs(dx), Math.abs(dy));
          x2 = activeShape.x1 + (Math.sign(dx || 1) * side) / aspect;
          y2 = activeShape.y1 + Math.sign(dy || 1) * side;
        } else {
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          const len = Math.hypot(dx, dy);
          x2 = activeShape.x1 + (Math.cos(angle) * len) / aspect;
          y2 = activeShape.y1 + Math.sin(angle) * len;
        }
      }
      activeShape.x2 = x2;
      activeShape.y2 = y2;
    }
    renderAnnotations();
  });

  const finishPointer = () => {
    if (dragMoveInfo) {
      dragMoveInfo = null;
      return;
    }
    if (!isDrawing || !activeShape) return;
    isDrawing = false;

    const valid = activeShape.points
      ? activeShape.points.length >= 2
      : Math.hypot(activeShape.x2 - activeShape.x1, activeShape.y2 - activeShape.y1) > 0.008;

    if (valid) {
      pushUndoSnapshot();
      state.draftShapes.push(activeShape);
      updateDraftUi();
    }
    activeShape = null;
    renderAnnotations();
  };

  annCanvas.addEventListener('pointerup', finishPointer);
  annCanvas.addEventListener('pointercancel', finishPointer);
}

function openInlineTextEditor(pt) {
  closeInlineTextEditor(true);
  const boxRect = overlayBox.getBoundingClientRect();
  const stageRect = stageEl.getBoundingClientRect();
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'canvas-text-editor';
  inp.placeholder = 'Callout label… (Enter)';
  inp.style.left = `${Math.min(boxRect.width - 150, Math.max(6, pt.x * boxRect.width))}px`;
  inp.style.top = `${Math.min(boxRect.height - 38, Math.max(6, pt.y * boxRect.height - 14))}px`;
  inp.style.borderColor = state.color;
  inp._pt = pt;
  overlayBox.appendChild(inp);
  textEditorEl = inp;
  setTimeout(() => inp.focus(), 10);

  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      closeInlineTextEditor(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeInlineTextEditor(false);
    }
  });
  inp.addEventListener('blur', () => closeInlineTextEditor(true));
  void stageRect;
}

function closeInlineTextEditor(commit) {
  if (!textEditorEl) return;
  const el = textEditorEl;
  textEditorEl = null;
  const txt = el.value.trim();
  const pt = el._pt;
  el.remove();
  if (commit && txt && pt) {
    pushUndoSnapshot();
    state.draftShapes.push({
      id: uid('sh'),
      type: 'text',
      color: state.color,
      width: state.strokeWidth,
      x: pt.x,
      y: pt.y,
      text: txt,
    });
    updateDraftUi();
    renderAnnotations();
  }
}

export function deleteSelectedShape() {
  if (!state.selectedShapeId) return false;
  pushUndoSnapshot();
  state.draftShapes = state.draftShapes.filter((s) => s.id !== state.selectedShapeId);
  state.selectedShapeId = null;
  updateDraftUi();
  renderAnnotations();
  return true;
}

/* ==========================================================================
   SHAPE HIT-TESTING (FOR SELECT / MOVE / ERASER)
   ========================================================================== */

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestShapes(shapes, pt) {
  const tol = 0.025;
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (s.type === 'pencil' || s.type === 'highlighter') {
      const pts = s.points || [];
      for (let j = 1; j < pts.length; j++) {
        if (distToSegment(pt.x, pt.y, pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y) < tol * 1.1) {
          return s;
        }
      }
    } else if (s.type === 'arrow' || s.type === 'line') {
      if (distToSegment(pt.x, pt.y, s.x1, s.y1, s.x2, s.y2) < tol) return s;
    } else if (s.type === 'rect' || s.type === 'spotlight') {
      const minX = Math.min(s.x1, s.x2);
      const maxX = Math.max(s.x1, s.x2);
      const minY = Math.min(s.y1, s.y2);
      const maxY = Math.max(s.y1, s.y2);
      const nearEdge =
        pt.x >= minX - tol &&
        pt.x <= maxX + tol &&
        pt.y >= minY - tol &&
        pt.y <= maxY + tol &&
        !(pt.x > minX + tol && pt.x < maxX - tol && pt.y > minY + tol && pt.y < maxY - tol);
      if (nearEdge) return s;
    } else if (s.type === 'ellipse') {
      const cx = (s.x1 + s.x2) / 2;
      const cy = (s.y1 + s.y2) / 2;
      const rx = Math.max(0.01, Math.abs(s.x2 - s.x1) / 2);
      const ry = Math.max(0.01, Math.abs(s.y2 - s.y1) / 2);
      const norm = ((pt.x - cx) ** 2) / (rx ** 2) + ((pt.y - cy) ** 2) / (ry ** 2);
      if (norm >= 0.55 && norm <= 1.55) return s;
    } else if (s.type === 'pin') {
      if (Math.hypot(pt.x - s.x, pt.y - s.y) < 0.032) return s;
    } else if (s.type === 'text') {
      if (pt.x >= s.x - 0.02 && pt.x <= s.x + 0.22 && pt.y >= s.y - 0.03 && pt.y <= s.y + 0.04) return s;
    }
  }
  return null;
}

/* ==========================================================================
   VECTOR SHAPE RENDERER (USED FOR LIVE OVERLAY + 4K PNG EXPORT)
   ========================================================================== */

export function drawShapesOnContext(ctx, w, h, shapes, selectedId = null, opacity = 1) {
  if (!shapes || !shapes.length) return;
  const scale = w / BASE_REF_WIDTH;

  ctx.save();
  ctx.globalAlpha = opacity;

  // Draw spotlight dimming layers first so other strokes sit crisply on top
  const spotlights = shapes.filter((s) => s.type === 'spotlight');
  if (spotlights.length) {
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    for (const sp of spotlights) {
      const rx = Math.min(sp.x1, sp.x2) * w;
      const ry = Math.min(sp.y1, sp.y2) * h;
      const rw = Math.abs(sp.x2 - sp.x1) * w;
      const rh = Math.abs(sp.y2 - sp.y1) * h;
      ctx.rect(rx, ry, rw, rh);
    }
    ctx.fill('evenodd');
    ctx.restore();
  }

  for (const s of shapes) {
    const lw = Math.max(1.5, (s.width || 4) * scale);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = s.color || '#FF3B5C';
    ctx.fillStyle = s.color || '#FF3B5C';
    ctx.lineWidth = lw;

    // Subtle dark halo behind strokes for maximum contrast over bright 4K frames
    if (s.type !== 'highlighter' && s.type !== 'spotlight') {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
      ctx.shadowBlur = Math.max(3, 5 * scale);
      ctx.shadowOffsetY = Math.max(1, 1.5 * scale);
    }

    if (s.type === 'pencil' || s.type === 'highlighter') {
      const pts = s.points || [];
      if (pts.length >= 2) {
        if (s.type === 'highlighter') {
          ctx.globalAlpha = opacity * 0.42;
          ctx.lineWidth = Math.max(10, (s.width || 12) * scale * 2.2);
        }
        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, pts[0].y * h);
        for (let i = 1; i < pts.length - 1; i++) {
          const xc = ((pts[i].x + pts[i + 1].x) / 2) * w;
          const yc = ((pts[i].y + pts[i + 1].y) / 2) * h;
          ctx.quadraticCurveTo(pts[i].x * w, pts[i].y * h, xc, yc);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * w, last.y * h);
        ctx.stroke();
      }
    } else if (s.type === 'line') {
      ctx.beginPath();
      ctx.moveTo(s.x1 * w, s.y1 * h);
      ctx.lineTo(s.x2 * w, s.y2 * h);
      ctx.stroke();
    } else if (s.type === 'arrow') {
      const x1 = s.x1 * w;
      const y1 = s.y1 * h;
      const x2 = s.x2 * w;
      const y2 = s.y2 * h;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(12 * scale, lw * 4.2);

      // Shorten shaft slightly so tip is razor-sharp
      const sx2 = x2 - Math.cos(angle) * headLen * 0.65;
      const sy2 = y2 - Math.sin(angle) * headLen * 0.65;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(sx2, sy2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6.5), y2 - headLen * Math.sin(angle - Math.PI / 6.5));
      ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6.5), y2 - headLen * Math.sin(angle + Math.PI / 6.5));
      ctx.closePath();
      ctx.fill();
    } else if (s.type === 'rect') {
      const rx = Math.min(s.x1, s.x2) * w;
      const ry = Math.min(s.y1, s.y2) * h;
      const rw = Math.abs(s.x2 - s.x1) * w;
      const rh = Math.abs(s.y2 - s.y1) * h;
      ctx.strokeRect(rx, ry, rw, rh);
    } else if (s.type === 'spotlight') {
      const rx = Math.min(s.x1, s.x2) * w;
      const ry = Math.min(s.y1, s.y2) * h;
      const rw = Math.abs(s.x2 - s.x1) * w;
      const rh = Math.abs(s.y2 - s.y1) * h;
      ctx.setLineDash([8 * scale, 5 * scale]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
    } else if (s.type === 'ellipse') {
      const cx = ((s.x1 + s.x2) / 2) * w;
      const cy = ((s.y1 + s.y2) / 2) * h;
      const rx = Math.max(1, (Math.abs(s.x2 - s.x1) / 2) * w);
      const ry = Math.max(1, (Math.abs(s.y2 - s.y1) / 2) * h);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.type === 'pin') {
      const px = s.x * w;
      const py = s.y * h;
      const r = Math.max(12, 16 * scale);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = Math.max(2, 2.5 * scale);
      ctx.strokeStyle = '#090B0E';
      ctx.stroke();
      // White inner ring
      ctx.lineWidth = Math.max(1.2, 1.5 * scale);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.beginPath();
      ctx.arc(px, py, r + 2 * scale, 0, Math.PI * 2);
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.fillStyle = s.color?.toLowerCase() === '#ffffff' || s.color?.toLowerCase() === '#ffb800' || s.color?.toLowerCase() === '#22e58b' ? '#07090c' : '#ffffff';
      ctx.font = `700 ${Math.round(r * 1.05)}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(s.num || '✕'), px, py + 0.8 * scale);
    } else if (s.type === 'text' && s.text) {
      const tx = s.x * w;
      const ty = s.y * h;
      const fontSize = Math.max(13, Math.round(16 * scale));
      ctx.font = `600 ${fontSize}px "Inter", sans-serif`;
      const metrics = ctx.measureText(s.text);
      const padX = 10 * scale;
      const padY = 6 * scale;
      const bw = metrics.width + padX * 2;
      const bh = fontSize + padY * 2;
      const rad = 6 * scale;

      ctx.fillStyle = 'rgba(9, 11, 15, 0.88)';
      ctx.beginPath();
      ctx.roundRect(tx, ty - bh / 2, bw, bh, rad);
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, 2 * scale);
      ctx.strokeStyle = s.color || '#FFB800';
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.fillStyle = '#F8FAFC';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(s.text, tx + padX, ty + 0.5 * scale);
    }

    // Selection bounding highlight
    if (selectedId && s.id === selectedId) {
      ctx.shadowBlur = 0;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = Math.max(1.2, 1.5 * scale);
      ctx.setLineDash([4 * scale, 3 * scale]);
      const b = getShapeBounds(s, w, h);
      ctx.strokeRect(b.x - 6 * scale, b.y - 6 * scale, b.w + 12 * scale, b.h + 12 * scale);
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  ctx.restore();
}

function getShapeBounds(s, w, h) {
  if (s.points?.length) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of s.points) {
      minX = Math.min(minX, p.x * w);
      minY = Math.min(minY, p.y * h);
      maxX = Math.max(maxX, p.x * w);
      maxY = Math.max(maxY, p.y * h);
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }
  if (s.x !== undefined) {
    return { x: s.x * w - 18, y: s.y * h - 18, w: 36, h: 36 };
  }
  const rx = Math.min(s.x1, s.x2) * w;
  const ry = Math.min(s.y1, s.y2) * h;
  return { x: rx, y: ry, w: Math.abs(s.x2 - s.x1) * w, h: Math.abs(s.y2 - s.y1) * h };
}

/**
 * Determine which saved comment annotations should be rendered on the current frame.
 */
export function getVisibleSavedComments() {
  if (!state.comments?.length) return [];
  if (state.pinnedViewCommentId) {
    const pinned = state.comments.find((c) => c.id === state.pinnedViewCommentId && c.annotations?.length);
    return pinned ? [{ comment: pinned, opacity: 1 }] : [];
  }
  if (!state.autoShowAnnotations) return [];

  const t = state.currentTime;
  const windowSec = state.paused ? 0.35 : 0.75;
  const matched = [];
  for (const c of state.comments) {
    if (!c.annotations?.length) continue;
    if (c.endTime != null && c.endTime > c.time) {
      if (t >= c.time - 0.08 && t <= c.endTime + 0.08) {
        matched.push({ comment: c, opacity: 1 });
      }
    } else {
      const dist = Math.abs(t - c.time);
      if (dist <= windowSec) {
        const op = state.paused ? 1 : Math.max(0.15, 1 - dist / windowSec);
        matched.push({ comment: c, opacity: op });
      }
    }
  }
  return matched;
}

export function renderAnnotations({ fromPlayback = false } = {}) {
  if (!annCtx || !annCanvas) return;
  const visible = getVisibleSavedComments();
  const hasDraft = state.draftShapes.length > 0;
  const isEmpty = !visible.length && !hasDraft && !activeShape;

  // Update viewing-note HUD chip only when visibility or label text actually changes
  const nextChipVisible = Boolean(visible.length && !hasDraft);
  let nextChipText = '';
  if (nextChipVisible) {
    const first = visible[0].comment;
    nextChipText =
      visible.length === 1
        ? `Annotation · ${first.author} @ ${formatTimecode(first.time, state.fps, 'smpte', true)}`
        : `${visible.length} annotations visible`;
  }
  if (nextChipVisible !== lastNoteChipVisible || nextChipText !== lastNoteChipText) {
    lastNoteChipVisible = nextChipVisible;
    lastNoteChipText = nextChipText;
    const noteChip = document.getElementById('hudViewingNoteChip');
    const noteText = document.getElementById('hudViewingNoteText');
    if (noteChip && noteText) {
      noteChip.classList.toggle('hidden', !nextChipVisible);
      if (nextChipVisible) noteText.textContent = nextChipText;
    }
  }

  // Zero work on empty video frames when canvas is already transparent (saves 60Hz full-frame GPU clears)
  if (isEmpty) {
    if (!canvasHasInk) return;
    annCtx.clearRect(0, 0, annCanvas.width, annCanvas.height);
    canvasHasInk = false;
    lastRenderedSig = '';
    return;
  }

  const w = annCanvas.width;
  const h = annCanvas.height;
  if (fromPlayback && !activeShape && !isDrawing && !dragMoveInfo) {
    const sig =
      `${w}x${h}|d:${state.draftShapes.length}:${state.selectedShapeId || ''}|` +
      visible.map((v) => `${v.comment.id}:${Math.round(v.opacity * 25)}`).join(',');
    if (sig === lastRenderedSig) return;
    lastRenderedSig = sig;
  } else {
    lastRenderedSig = '';
  }

  annCtx.clearRect(0, 0, w, h);

  for (const { comment, opacity } of visible) {
    drawShapesOnContext(annCtx, w, h, comment.annotations, null, hasDraft ? opacity * 0.35 : opacity);
  }

  if (hasDraft) {
    drawShapesOnContext(annCtx, w, h, state.draftShapes, state.selectedShapeId, 1);
  }
  if (activeShape) {
    drawShapesOnContext(annCtx, w, h, [activeShape], null, 1);
  }
  canvasHasInk = true;
}

/* ==========================================================================
   BROADCAST SAFE-ZONE & ASPECT CROP GUIDES
   ========================================================================== */

export function renderGuides() {
  if (!guidesCtx || !guidesCanvas) return;
  const mode = state.guides;
  if (!mode || mode === 'none') {
    if (guidesCanvas.width !== 1 || guidesCanvas.height !== 1) {
      guidesCanvas.width = 1;
      guidesCanvas.height = 1;
    } else {
      guidesCtx.clearRect(0, 0, 1, 1);
    }
    return;
  }
  if (guidesCanvas.width !== cachedOverlayW || guidesCanvas.height !== cachedOverlayH) {
    guidesCanvas.width = cachedOverlayW;
    guidesCanvas.height = cachedOverlayH;
  }
  const w = guidesCanvas.width;
  const h = guidesCanvas.height;
  guidesCtx.clearRect(0, 0, w, h);

  const ctx = guidesCtx;
  ctx.save();
  const px = Math.max(1, window.devicePixelRatio || 1);
  ctx.lineWidth = px;

  if (mode === 'thirds') {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    for (const f of [1 / 3, 2 / 3]) {
      ctx.beginPath();
      ctx.moveTo(w * f, 0);
      ctx.lineTo(w * f, h);
      ctx.moveTo(0, h * f);
      ctx.lineTo(w, h * f);
      ctx.stroke();
    }
  } else if (mode === 'safe') {
    // SMPTE RP 2046 Action Safe (93% / 90%) & Title Safe (80%)
    ctx.strokeStyle = 'rgba(47, 155, 255, 0.5)';
    ctx.setLineDash([6 * px, 4 * px]);
    ctx.strokeRect(w * 0.05, h * 0.05, w * 0.9, h * 0.9);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
    ctx.strokeRect(w * 0.1, h * 0.1, w * 0.8, h * 0.8);
    ctx.setLineDash([]);
    ctx.font = `600 ${Math.round(10 * px)}px "JetBrains Mono", monospace`;
    ctx.fillStyle = 'rgba(47, 155, 255, 0.75)';
    ctx.fillText('ACTION SAFE 90%', w * 0.056, h * 0.05 + 13 * px);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.8)';
    ctx.fillText('TITLE SAFE 80%', w * 0.106, h * 0.1 + 13 * px);
  } else if (mode === 'crosshair') {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, Math.min(w, h) * 0.04, 0, Math.PI * 2);
    ctx.stroke();
  } else if (mode.startsWith('crop_')) {
    const targetRatio = mode === 'crop_9_16' ? 9 / 16 : mode === 'crop_4_5' ? 4 / 5 : 1;
    let cw = h * targetRatio;
    let ch = h;
    if (cw > w) {
      cw = w;
      ch = w / targetRatio;
    }
    const cx = (w - cw) / 2;
    const cy = (h - ch) / 2;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.rect(cx, cy, cw, ch);
    ctx.fill('evenodd');
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.lineWidth = 1.5 * px;
    ctx.strokeRect(cx, cy, cw, ch);
    ctx.font = `600 ${Math.round(10 * px)}px "JetBrains Mono", monospace`;
    ctx.fillStyle = 'rgba(245, 158, 11, 0.92)';
    const label = mode === 'crop_9_16' ? '9:16 VERTICAL' : mode === 'crop_4_5' ? '4:5 SOCIAL' : '1:1 SQUARE';
    ctx.fillText(label, cx + 8 * px, cy + 15 * px);
  }
  ctx.restore();
}

/* ==========================================================================
   MINI VECTOR SVG PREVIEW FOR COMMENT CARDS
   ========================================================================== */

export function buildAnnotationMiniSvg(shapes) {
  if (!shapes?.length) return '';
  const els = shapes
    .map((s) => {
      const c = s.color || '#FF3B5C';
      if (s.type === 'pencil' || s.type === 'highlighter') {
        const d = (s.points || [])
          .map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x * 160).toFixed(1)},${(p.y * 90).toFixed(1)}`)
          .join(' ');
        const op = s.type === 'highlighter' ? 0.5 : 1;
        const sw = s.type === 'highlighter' ? 6 : 2.2;
        return `<path d="${d}" stroke="${c}" stroke-width="${sw}" stroke-opacity="${op}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
      }
      if (s.type === 'line' || s.type === 'arrow') {
        return `<line x1="${(s.x1 * 160).toFixed(1)}" y1="${(s.y1 * 90).toFixed(1)}" x2="${(s.x2 * 160).toFixed(1)}" y2="${(s.y2 * 90).toFixed(1)}" stroke="${c}" stroke-width="2.4" stroke-linecap="round"/>`;
      }
      if (s.type === 'rect' || s.type === 'spotlight') {
        const x = Math.min(s.x1, s.x2) * 160;
        const y = Math.min(s.y1, s.y2) * 90;
        const rw = Math.abs(s.x2 - s.x1) * 160;
        const rh = Math.abs(s.y2 - s.y1) * 90;
        const dash = s.type === 'spotlight' ? ' stroke-dasharray="4 2"' : '';
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" stroke="${c}" stroke-width="2.2" fill="${s.type === 'spotlight' ? c : 'none'}" fill-opacity="${s.type === 'spotlight' ? 0.14 : 0}"${dash}/>`;
      }
      if (s.type === 'ellipse') {
        const cx = ((s.x1 + s.x2) / 2) * 160;
        const cy = ((s.y1 + s.y2) / 2) * 90;
        const rx = Math.abs(s.x2 - s.x1) * 80;
        const ry = Math.abs(s.y2 - s.y1) * 45;
        return `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" stroke="${c}" stroke-width="2.2" fill="none"/>`;
      }
      if (s.type === 'pin') {
        return `<circle cx="${(s.x * 160).toFixed(1)}" cy="${(s.y * 90).toFixed(1)}" r="6" fill="${c}" stroke="#090B0E" stroke-width="1.2"/>`;
      }
      if (s.type === 'text') {
        return `<rect x="${(s.x * 160).toFixed(1)}" y="${(s.y * 90 - 4).toFixed(1)}" width="30" height="8" rx="2" fill="${c}" fill-opacity="0.8"/>`;
      }
      return '';
    })
    .join('');

  return `<svg viewBox="0 0 160 90" xmlns="http://www.w3.org/2000/svg">${els}</svg>`;
}

/* ==========================================================================
   FULL-RESOLUTION 4K / 1080p ANNOTATED FRAME SNAPSHOT COMPOSITOR
   ========================================================================== */

export function captureAnnotatedFrameDataUrl(demoPlayer = null, includeBurnIn = true) {
  let w = 1920;
  let h = 1080;
  const off = document.createElement('canvas');
  const ctx = off.getContext('2d');

  if (state.playbackMode === 'demo' && demoPlayer) {
    w = 1920;
    h = 1080;
    off.width = w;
    off.height = h;
    demoPlayer.renderTo(ctx, w, h);
  } else if (state.playbackMode === 'proxy') {
    throw new Error('Switch from Drive Proxy mode to Original (Direct) mode to export full-resolution PNG frames.');
  } else {
    w = videoEl.videoWidth || state.asset?.width || 1920;
    h = videoEl.videoHeight || state.asset?.height || 1080;
    off.width = w;
    off.height = h;
    ctx.drawImage(videoEl, 0, 0, w, h);
  }

  for (const { comment, opacity } of getVisibleSavedComments()) {
    drawShapesOnContext(ctx, w, h, comment.annotations, null, opacity);
  }
  if (state.draftShapes.length) {
    drawShapesOnContext(ctx, w, h, state.draftShapes, null, 1);
  }

  if (includeBurnIn) {
    const scale = w / 1920;
    const tc = formatTimecode(state.currentTime, state.fps, 'smpte');
    const frameNum = Math.round(state.currentTime * state.fps);
    const label = `${state.asset?.name || 'Video'}  ·  ${tc}  ·  FRM ${frameNum}  ·  ${w}×${h}`;
    ctx.font = `600 ${Math.round(19 * scale)}px "JetBrains Mono", monospace`;
    const tw = ctx.measureText(label).width;
    const padX = 16 * scale;
    const padY = 10 * scale;
    const bx = 24 * scale;
    const by = 22 * scale;
    ctx.fillStyle = 'rgba(7, 9, 12, 0.78)';
    ctx.beginPath();
    ctx.roundRect(bx, by, tw + padX * 2, 22 * scale + padY * 2, 7 * scale);
    ctx.fill();
    ctx.fillStyle = '#F2F4F8';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + padX, by + 11 * scale + padY);
  }

  try {
    return { dataUrl: off.toDataURL('image/png'), width: w, height: h };
  } catch {
    throw new Error(
      'Frame PNG export requires signing in (or a restricted Drive API key in Share settings) because browsers block pixel export on cross-origin guest video streams.'
    );
  }
}
