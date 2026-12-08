/**
 * Interactive Built-In Demo Showcase (3 Cinema Scenes, 24fps, Pre-Loaded Vector Annotations)
 * Lets anyone inspect the full Frame-by-Frame Review & Annotation Studio immediately
 * before signing into Google Drive or opening a local 4K file.
 */

export const DEMO_ASSETS = [
  {
    id: 'demo_nordic_cut_4k',
    name: 'Nordic_Coast_Doc_Master_V3_4K.mp4',
    source: 'demo',
    isDemo: true,
    mimeType: 'video/mp4',
    size: 1648291042,
    width: 3840,
    height: 2160,
    fps: 24,
    durationMs: 18000,
    modifiedTime: new Date(Date.now() - 42 * 60 * 1000).toISOString(),
    thumbnailLink: './assets/demo-thumb-1.jpg',
    demoPlaylist: [
      { src: './assets/demo-iceland.jpg', start: 0, end: 6, label: 'SC 01 — ICELAND AERIAL', zoomFrom: 1.0, zoomTo: 1.08, panX: -0.015 },
      { src: './assets/demo-lab.jpg', start: 6, end: 12, label: 'SC 02 — ATMOSPHERE LAB', zoomFrom: 1.05, zoomTo: 1.0, panX: 0.012 },
      { src: './assets/demo-studio.jpg', start: 12, end: 18, label: 'SC 03 — OPTICS CLOSEUP', zoomFrom: 1.0, zoomTo: 1.07, panX: 0.0 },
    ],
  },
  {
    id: 'demo_atmo_lab_1080p',
    name: 'Atmospheric_Lab_Sequence_B_1080p.mp4',
    source: 'demo',
    isDemo: true,
    mimeType: 'video/mp4',
    size: 482910336,
    width: 1920,
    height: 1080,
    fps: 24,
    durationMs: 12000,
    modifiedTime: new Date(Date.now() - 3.5 * 3600 * 1000).toISOString(),
    thumbnailLink: './assets/demo-thumb-2.jpg',
    demoPlaylist: [
      { src: './assets/demo-lab.jpg', start: 0, end: 6, label: 'SC 02A — REACTOR VESSEL', zoomFrom: 1.0, zoomTo: 1.09, panX: 0.01 },
      { src: './assets/demo-iceland.jpg', start: 6, end: 12, label: 'SC 02B — EXT FIELD MATCH', zoomFrom: 1.06, zoomTo: 1.0, panX: -0.01 },
    ],
  },
  {
    id: 'demo_lens_spot_4k',
    name: 'Prime_50mm_Commercial_Grade_4K.mp4',
    source: 'demo',
    isDemo: true,
    mimeType: 'video/mp4',
    size: 912445900,
    width: 3840,
    height: 2160,
    fps: 24,
    durationMs: 12000,
    modifiedTime: new Date(Date.now() - 22 * 3600 * 1000).toISOString(),
    thumbnailLink: './assets/demo-thumb-3.jpg',
    demoPlaylist: [
      { src: './assets/demo-studio.jpg', start: 0, end: 6, label: 'SC 03A — HERO LENS', zoomFrom: 1.0, zoomTo: 1.1, panX: -0.01 },
      { src: './assets/demo-lab.jpg', start: 6, end: 12, label: 'SC 03B — GLASS BOKEH', zoomFrom: 1.08, zoomTo: 1.0, panX: 0.01 },
    ],
  },
];

export const DEMO_REVIEWS = {
  demo_nordic_cut_4k: {
    version: 1,
    fileId: 'demo_nordic_cut_4k',
    fileName: 'Nordic_Coast_Doc_Master_V3_4K.mp4',
    fps: 24,
    status: 'changes_requested',
    updatedAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
    comments: [
      {
        id: 'dc_1',
        time: 1.5,
        endTime: 3.25,
        frame: 36,
        author: 'Maya Lin',
        tag: 'color',
        text: 'Pull back highlights on the orange horizon break by ~0.3 stops — slightly clipping on Rec.709 monitors. Love the cool contrast against the cliff face.',
        createdAt: new Date(Date.now() - 55 * 60 * 1000).toISOString(),
        resolved: false,
        replies: [
          {
            id: 'dr_1',
            author: 'Alex Rivera',
            text: 'Good catch — adding a soft qualifier roll-off in Resolve before V4 export.',
            createdAt: new Date(Date.now() - 24 * 60 * 1000).toISOString(),
          },
        ],
        annotations: [
          {
            id: 's_1',
            type: 'rect',
            color: '#FFB800',
            width: 4,
            x1: 0.37,
            y1: 0.16,
            x2: 0.85,
            y2: 0.27,
          },
          {
            id: 's_2',
            type: 'arrow',
            color: '#FF3B5C',
            width: 4,
            x1: 0.31,
            y1: 0.31,
            x2: 0.43,
            y2: 0.23,
          },
          {
            id: 's_3',
            type: 'text',
            color: '#FFB800',
            width: 4,
            x: 0.17,
            y: 0.33,
            text: '-0.3 stop highlight roll-off',
          },
        ],
      },
      {
        id: 'dc_2',
        time: 4.125,
        endTime: null,
        frame: 99,
        author: 'Alex Rivera',
        tag: 'fix',
        text: 'Check waterfall mist plume here — subtle micro-flicker from deflicker pass. Feather mask around the upper edge of the cascade.',
        createdAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
        resolved: false,
        replies: [],
        annotations: [
          {
            id: 's_4',
            type: 'ellipse',
            color: '#FF3B5C',
            width: 4,
            x1: 0.17,
            y1: 0.37,
            x2: 0.33,
            y2: 0.72,
          },
          {
            id: 's_5',
            type: 'pin',
            color: '#FF3B5C',
            width: 4,
            x: 0.24,
            y: 0.44,
            num: 1,
          },
        ],
      },
      {
        id: 'dc_3',
        time: 8.25,
        endTime: 10.5,
        frame: 198,
        author: 'Maya Lin',
        tag: 'gfx',
        text: 'Spotlight the condensation chamber and drop a subtle lower-third callout (`CHAMBER PRESSURE · 1.04 ATM`) while VO mentions acidification.',
        createdAt: new Date(Date.now() - 32 * 60 * 1000).toISOString(),
        resolved: false,
        replies: [],
        annotations: [
          {
            id: 's_6',
            type: 'spotlight',
            color: '#00D4FF',
            width: 3,
            x1: 0.36,
            y1: 0.25,
            x2: 0.62,
            y2: 0.80,
          },
          {
            id: 's_7',
            type: 'arrow',
            color: '#00D4FF',
            width: 4,
            x1: 0.72,
            y1: 0.35,
            x2: 0.61,
            y2: 0.42,
          },
          {
            id: 's_8',
            type: 'text',
            color: '#00D4FF',
            width: 4,
            x: 0.67,
            y: 0.30,
            text: 'Add pressure HUD callout',
          },
        ],
      },
      {
        id: 'dc_4',
        time: 14.5,
        endTime: null,
        frame: 348,
        author: 'Samira Patel',
        tag: 'approved',
        text: 'Rim light balance on the 50mm barrel markings is tack sharp in 4K. Approved for final master.',
        createdAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
        resolved: true,
        replies: [],
        annotations: [
          {
            id: 's_9',
            type: 'highlighter',
            color: '#22E58B',
            width: 9,
            points: [
              { x: 0.48, y: 0.47 },
              { x: 0.51, y: 0.47 },
              { x: 0.54, y: 0.48 },
              { x: 0.52, y: 0.56 },
            ],
          },
        ],
      },
    ],
  },
};

/**
 * Lightweight frame-accurate Canvas Demo Player for instant offline preview
 * Uses our photorealistic 16:9 cinema frames with smooth Ken Burns camera moves
 * and exact 24fps frame stepping.
 */
export class DemoPlayer {
  constructor(canvas, onTimeUpdate, onStateChange) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.stageEl = document.getElementById('demoStage');
    this.imgA = document.getElementById('demoImgA');
    this.imgB = document.getElementById('demoImgB');
    this.slateEl = document.getElementById('demoSlate');
    this.onTimeUpdate = onTimeUpdate;
    this.onStateChange = onStateChange;
    this.playlist = [];
    this.images = new Map();
    this.duration = 18;
    this._currentTime = 0;
    this.paused = true;
    this.playbackRate = 1;
    this.muted = false;
    this.volume = 0.85;
    this.fps = 24;
    this.videoWidth = 1920;
    this.videoHeight = 1080;
    this._raf = null;
    this._lastTs = 0;
    this._lastSrcA = '';
    this._lastSrcB = '';
    this.canvas.width = 1280;
    this.canvas.height = 720;
  }

  get currentTime() {
    return this._currentTime;
  }

  set currentTime(val) {
    this._currentTime = Math.max(0, Math.min(this.duration, Number(val) || 0));
    this.render();
    this.onTimeUpdate?.(this._currentTime);
  }

  setVisible(visible) {
    this.stageEl?.classList.toggle('hidden', !visible);
  }

  async load(asset) {
    this.pause();
    this.playlist = asset.demoPlaylist || DEMO_ASSETS[0].demoPlaylist;
    this.duration = (asset.durationMs || 18000) / 1000;
    this.fps = asset.fps || 24;
    this.videoWidth = asset.width || 3840;
    this.videoHeight = asset.height || 2160;
    this._currentTime = 0;
    this._lastSrcA = '';
    this._lastSrcB = '';
    this.setVisible(true);

    // Paint initial frame src immediately on the native DOM <img> for zero-flash display
    if (this.imgA && this.playlist[0]) {
      const firstSrc = this.playlist[0].src;
      this.imgA.onload = () => {
        if (this.imgA.naturalWidth) this.images.set(this._lastSrcA, this.imgA);
      };
      this.imgA.src = firstSrc;
      this._lastSrcA = firstSrc;
    }

    await Promise.all(
      this.playlist.map(
        (seg) =>
          new Promise((resolve) => {
            if (this.images.has(seg.src)) return resolve();
            const img = new Image();
            img.decoding = 'sync';
            img.onload = () => {
              this.images.set(seg.src, img);
              resolve();
            };
            img.onerror = () => resolve();
            img.src = seg.src;
          })
      )
    );
    this.render();
    this.onTimeUpdate?.(0);
    this.onStateChange?.();
  }

  play() {
    if (!this.paused) return Promise.resolve();
    if (this._currentTime >= this.duration - 0.02) this._currentTime = 0;
    this.paused = false;
    this._lastTs = performance.now();
    this.onStateChange?.();
    const tick = (now) => {
      if (this.paused) return;
      const dt = Math.min(0.1, (now - this._lastTs) / 1000);
      this._lastTs = now;
      this._currentTime += dt * this.playbackRate;
      if (this._currentTime >= this.duration) {
        this._currentTime = this.duration;
        this.render();
        this.onTimeUpdate?.(this._currentTime);
        this.pause();
        this.onEnded?.();
        return;
      }
      if (this._currentTime < 0) {
        this._currentTime = 0;
        this.pause();
      }
      this.render();
      this.onTimeUpdate?.(this._currentTime);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
    return Promise.resolve();
  }

  pause() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
    if (!this.paused) {
      this.paused = true;
      this.onStateChange?.();
    }
  }

  _getTransform(seg, localT) {
    const len = Math.max(0.001, seg.end - seg.start);
    const p = Math.max(0, Math.min(1, localT / len));
    const scale = seg.zoomFrom + (seg.zoomTo - seg.zoomFrom) * p;
    const panXPct = (seg.panX || 0) * (p - 0.5) * 100;
    return { scale, panXPct, p };
  }

  _resolveImg(src) {
    const cached = this.images.get(src);
    if (cached && (cached.naturalWidth || cached.width)) return cached;
    if (this.imgA && this._lastSrcA === src && this.imgA.complete && this.imgA.naturalWidth) return this.imgA;
    if (this.imgB && this._lastSrcB === src && this.imgB.complete && this.imgB.naturalWidth) return this.imgB;
    return null;
  }

  drawSegment(ctx, w, h, seg, localT, alpha = 1) {
    const img = this._resolveImg(seg.src);
    if (!img) return;
    const iw = img.naturalWidth || img.width || 0;
    const ih = img.naturalHeight || img.height || 0;
    if (!iw || !ih) return;

    const { scale, p } = this._getTransform(seg, localT);
    const tx = (seg.panX || 0) * (p - 0.5) * w;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2 + tx, h / 2);
    ctx.scale(scale, scale);
    const imgRatio = iw / ih;
    const boxRatio = w / h;
    let dw = w;
    let dh = h;
    if (imgRatio > boxRatio) {
      dw = h * imgRatio;
    } else {
      dh = w / imgRatio;
    }
    ctx.drawImage(img, 0, 0, iw, ih, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  renderTo(ctx, w, h) {
    ctx.fillStyle = '#050608';
    ctx.fillRect(0, 0, w, h);
    const t = this._currentTime;
    const idx = Math.max(
      0,
      this.playlist.findIndex((s) => t >= s.start && t <= s.end)
    );
    const seg = this.playlist[idx] || this.playlist[0];
    if (!seg) return;

    this.drawSegment(ctx, w, h, seg, t - seg.start, 1);

    const fadeDur = 0.45;
    if (idx < this.playlist.length - 1 && seg.end - t < fadeDur) {
      const next = this.playlist[idx + 1];
      const mix = 1 - (seg.end - t) / fadeDur;
      this.drawSegment(ctx, w, h, next, 0, Math.max(0, Math.min(1, mix)));
    }

    const vg = ctx.createRadialGradient(w * 0.5, h * 0.5, w * 0.34, w * 0.5, h * 0.5, w * 0.72);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.3)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, w, h);

    const frameNum = Math.round(t * this.fps);
    ctx.save();
    ctx.font = `600 ${Math.round(h * 0.016)}px "JetBrains Mono", monospace`;
    ctx.fillStyle = 'rgba(242, 244, 248, 0.65)';
    ctx.fillText(`DEMO REEL  ·  ${seg.label}  ·  FRM ${String(frameNum).padStart(4, '0')}`, w * 0.022, h * 0.962);
    ctx.restore();
  }

  render() {
    const t = this._currentTime;
    const idx = Math.max(
      0,
      this.playlist.findIndex((s) => t >= s.start && t <= s.end)
    );
    const seg = this.playlist[idx] || this.playlist[0];
    if (!seg) return;

    // 1. Update crisp GPU-composited DOM <img> stage (locked inside #overlayBox)
    if (this.imgA) {
      if (this._lastSrcA !== seg.src) {
        this._lastSrcA = seg.src;
        this.imgA.src = seg.src;
      }
      const tr = this._getTransform(seg, t - seg.start);
      this.imgA.style.transform = `translate3d(${tr.panXPct.toFixed(3)}%, 0, 0) scale(${tr.scale.toFixed(4)})`;
      this.imgA.style.opacity = '1';
    }

    const fadeDur = 0.45;
    if (this.imgB) {
      if (idx < this.playlist.length - 1 && seg.end - t < fadeDur) {
        const next = this.playlist[idx + 1];
        if (this._lastSrcB !== next.src) {
          this._lastSrcB = next.src;
          this.imgB.src = next.src;
        }
        const mix = Math.max(0, Math.min(1, 1 - (seg.end - t) / fadeDur));
        const trB = this._getTransform(next, 0);
        this.imgB.style.transform = `translate3d(${trB.panXPct.toFixed(3)}%, 0, 0) scale(${trB.scale.toFixed(4)})`;
        this.imgB.style.opacity = mix.toFixed(3);
      } else {
        this.imgB.style.opacity = '0';
      }
    }

    if (this.slateEl) {
      const frameNum = Math.round(t * this.fps);
      this.slateEl.textContent = `DEMO REEL  ·  ${seg.label}  ·  FRM ${String(frameNum).padStart(4, '0')}`;
    }

    // 2. Keep backing canvas rendered cleanly as well
    this.renderTo(this.ctx, this.canvas.width, this.canvas.height);
  }

  destroy() {
    this.pause();
    this.setVisible(false);
  }
}
