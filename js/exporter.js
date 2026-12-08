/**
 * Export & Import Suite
 * - Full-resolution 4K / 1080p Annotated Frame PNG (with SMPTE burn-in)
 * - Markdown Edit Sheet (ready for editors / Antigravity)
 * - Premiere Pro / DaVinci Resolve CSV Markers
 * - CMX 3600 Markers EDL
 * - Review JSON Backup & Import
 * - Push comments directly to native Google Drive Comments API
 */

import { state, TAG_META, showToast } from './state.js';
import { formatTimecode } from './timecode.js';
import { captureAnnotatedFrameDataUrl } from './annotations.js';
import { getDemoPlayer } from './player.js';
import { buildReviewPayload, applyReviewData, scheduleReviewSave } from './comments.js';
import { pushCommentsToNativeDrive } from './driveApi.js';

function triggerDownload(filename, content, mimeType = 'text/plain;charset=utf-8') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function safeBaseName() {
  return (state.asset?.name || 'video')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 64);
}

export function exportAnnotatedPng() {
  try {
    const { dataUrl, width, height } = captureAnnotatedFrameDataUrl(getDemoPlayer(), true);
    const tc = formatTimecode(state.currentTime, state.fps, 'smpte').replace(/[:;]/g, '-');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `${safeBaseName()}_${tc}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast(`Exported ${width}×${height} annotated PNG frame.`, 'success');
  } catch (err) {
    showToast(err.message || 'Could not capture frame PNG.', 'error');
  }
}

export function exportMarkdownEditSheet() {
  const sorted = [...state.comments].sort((a, b) => a.time - b.time);
  const lines = [
    `# Video Review Sheet — ${state.asset?.name || 'Untitled'}`,
    '',
    `- **Status:** \`${state.reviewStatus}\``,
    `- **Frame Rate:** ${state.fps} fps`,
    `- **Resolution:** ${state.asset?.width ? `${state.asset.width}×${state.asset.height}` : 'Original'}`,
    state.asset?.webViewLink ? `- **Google Drive:** ${state.asset.webViewLink}` : '',
    `- **Exported:** ${new Date().toISOString()}`,
    `- **Total Notes:** ${sorted.length} (${sorted.filter((c) => !c.resolved).length} open)`,
    '',
    '## Timecoded Feedback',
    '',
  ].filter((x) => x !== '');

  if (!sorted.length) {
    lines.push('_No comments recorded._');
  } else {
    sorted.forEach((c, i) => {
      const tc = formatTimecode(c.time, state.fps, 'smpte');
      const end = c.endTime != null ? ` → ${formatTimecode(c.endTime, state.fps, 'smpte')}` : '';
      const tag = (TAG_META[c.tag]?.label || c.tag || 'Note').toUpperCase();
      const box = c.resolved ? '[x]' : '[ ]';
      const ann = c.annotations?.length ? ` · _${c.annotations.length} frame drawing(s)_` : '';
      lines.push(`- ${box} **#${i + 1} \`${tc}${end}\` (Frame ${c.frame})** · **${tag}** — ${c.author}${ann}`);
      lines.push(`  ${c.text}`);
      for (const r of c.replies || []) {
        lines.push(`  - **${r.author}:** ${r.text}`);
      }
    });
  }

  triggerDownload(`${safeBaseName()}_review.md`, lines.join('\n') + '\n', 'text/markdown;charset=utf-8');
  showToast('Exported Markdown edit sheet (.md).', 'success');
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportCsvMarkers() {
  const sorted = [...state.comments].sort((a, b) => a.time - b.time);
  const rows = [
    ['Marker Name', 'Description', 'In', 'Out', 'Duration', 'Marker Type', 'Color', 'Author', 'Frame', 'Status', 'Annotations'],
  ];
  const colorMap = {
    fix: 'Red',
    color: 'Yellow',
    audio: 'Cyan',
    gfx: 'Blue',
    cut: 'Orange',
    approved: 'Green',
    note: 'Cream',
  };
  for (const c of sorted) {
    const tcIn = formatTimecode(c.time, state.fps, 'smpte');
    const tcOut = c.endTime != null ? formatTimecode(c.endTime, state.fps, 'smpte') : tcIn;
    const dur = c.endTime != null ? formatTimecode(Math.max(0, c.endTime - c.time), state.fps, 'smpte') : '00:00:00:00';
    rows.push([
      `[${(TAG_META[c.tag]?.label || 'Note').toUpperCase()}] ${c.author}`,
      c.text,
      tcIn,
      tcOut,
      dur,
      'Comment',
      colorMap[c.tag] || 'Blue',
      c.author,
      c.frame,
      c.resolved ? 'Resolved' : 'Open',
      c.annotations?.length || 0,
    ]);
  }
  const csv = rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
  triggerDownload(`${safeBaseName()}_markers.csv`, csv, 'text/csv;charset=utf-8');
  showToast('Exported Premiere / Resolve markers (.csv).', 'success');
}

export function exportEdlMarkers() {
  const sorted = [...state.comments].sort((a, b) => a.time - b.time);
  const title = safeBaseName().toUpperCase().slice(0, 40);
  const resolveColor = {
    fix: 'ResolveColorRed',
    color: 'ResolveColorYellow',
    audio: 'ResolveColorCyan',
    gfx: 'ResolveColorBlue',
    cut: 'ResolveColorSand',
    approved: 'ResolveColorGreen',
    note: 'ResolveColorCream',
  };
  const lines = [`TITLE: ${title}`, 'FCM: NON-DROP FRAME', ''];
  sorted.forEach((c, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const tcIn = formatTimecode(c.time, state.fps, 'smpte').replace(/;/g, ':');
    const tcOut = formatTimecode(c.endTime != null ? c.endTime : c.time + 1 / state.fps, state.fps, 'smpte').replace(/;/g, ':');
    const cleanText = c.text.replace(/[\r\n|]+/g, ' ').trim();
    lines.push(`${num}  001      V     C        ${tcIn} ${tcOut} ${tcIn} ${tcOut}`);
    lines.push(` |C:${resolveColor[c.tag] || 'ResolveColorBlue'} |M:${c.author} - ${cleanText} |D:${c.endTime ? Math.max(1, Math.round((c.endTime - c.time) * state.fps)) : 1}`);
    lines.push('');
  });
  triggerDownload(`${safeBaseName()}_markers.edl`, lines.join('\r\n'), 'text/plain;charset=utf-8');
  showToast('Exported CMX 3600 Resolve/Premiere EDL (.edl).', 'success');
}

export function exportBackupJson() {
  const payload = buildReviewPayload();
  triggerDownload(`review_${safeBaseName()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  showToast('Downloaded review backup JSON.', 'success');
}

export function initExporter() {
  const btn = document.getElementById('exportMenuBtn');
  const menu = document.getElementById('exportDropdown');

  const closeMenu = () => {
    menu?.classList.add('hidden');
    btn?.setAttribute('aria-expanded', 'false');
  };

  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const hidden = menu?.classList.toggle('hidden');
    btn.setAttribute('aria-expanded', String(!hidden));
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('#exportDropdown, #exportMenuBtn')) closeMenu();
  });

  document.getElementById('expPngBtn')?.addEventListener('click', () => {
    closeMenu();
    exportAnnotatedPng();
  });
  document.getElementById('snapPngQuickBtn')?.addEventListener('click', exportAnnotatedPng);

  document.getElementById('expMdBtn')?.addEventListener('click', () => {
    closeMenu();
    exportMarkdownEditSheet();
  });
  document.getElementById('expCsvBtn')?.addEventListener('click', () => {
    closeMenu();
    exportCsvMarkers();
  });
  document.getElementById('expEdlBtn')?.addEventListener('click', () => {
    closeMenu();
    exportEdlMarkers();
  });
  document.getElementById('expJsonBtn')?.addEventListener('click', () => {
    closeMenu();
    exportBackupJson();
  });

  document.getElementById('expPushDriveCommentsBtn')?.addEventListener('click', async () => {
    closeMenu();
    if (!state.asset || state.asset.source !== 'drive') {
      showToast('Open a Google Drive video (signed in) to push native Drive comments.', 'warn');
      return;
    }
    try {
      const pushed = await pushCommentsToNativeDrive(state.asset.id, state.comments, state.fps);
      if (pushed > 0) {
        scheduleReviewSave();
        showToast(`Pushed ${pushed} timecoded comment${pushed > 1 ? 's' : ''} to Google Drive!`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const impInput = document.getElementById('importJsonInput');
  document.getElementById('impJsonBtn')?.addEventListener('click', () => {
    closeMenu();
    impInput?.click();
  });
  impInput?.addEventListener('change', async () => {
    const file = impInput.files?.[0];
    impInput.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!Array.isArray(data.comments)) throw new Error('Invalid DriveFrame review JSON file.');
      applyReviewData(data);
      scheduleReviewSave();
      showToast(`Imported ${data.comments.length} comment(s) & annotations.`, 'success');
    } catch (err) {
      showToast(err.message || 'Could not import JSON.', 'error');
    }
  });

  document.getElementById('shareLinkBtn')?.addEventListener('click', async () => {
    const u = new URL(location.href);
    u.search = '';
    if (state.asset?.source === 'drive' || state.asset?.source === 'bridge') {
      u.searchParams.set('fileId', state.asset.id);
      if (state.asset.resourceKey) u.searchParams.set('rk', state.asset.resourceKey);
    } else if (state.asset?.source === 'demo') {
      u.searchParams.set('demo', state.asset.id);
    }
    if (state.currentTime > 0.1) {
      u.searchParams.set('t', state.currentTime.toFixed(2));
    }
    if (state.clientId && !window.DRIVEFRAME_CONFIG?.googleClientId) {
      u.searchParams.set('client_id', state.clientId);
    }
    try {
      await navigator.clipboard.writeText(u.toString());
      showToast(`Copied review link at ${formatTimecode(state.currentTime, state.fps, 'smpte', true)}`, 'success');
    } catch {
      prompt('Copy review link:', u.toString());
    }
  });
}
