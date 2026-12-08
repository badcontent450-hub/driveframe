/**
 * Precision SMPTE Timecode & Frame Math Utilities
 */

export function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function timeToFrame(seconds, fps = 24) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.max(0, Math.round(seconds * fps));
}

export function frameToTime(frame, fps = 24) {
  if (!Number.isFinite(frame) || frame <= 0) return 0;
  // Offset by tiny epsilon (+0.0005s) so video decoders reliably snap onto target frame
  return Math.max(0, frame / fps + 0.0002);
}

/**
 * Format seconds as SMPTE `HH:MM:SS:FF` (or `MM:SS:FF` when compact && < 1h)
 */
export function formatTimecode(seconds, fps = 24, mode = 'smpte', compact = false) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const nominalFps = Math.round(fps) || 24;
  const totalFrames = Math.round(safe * fps);

  if (mode === 'frames') {
    return `F ${String(totalFrames).padStart(5, '0')}`;
  }
  if (mode === 'seconds') {
    return `${safe.toFixed(3)}s`;
  }

  const ff = totalFrames % nominalFps;
  const totalSec = Math.floor(totalFrames / nominalFps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const sep = Math.abs(fps - 29.97) < 0.05 || Math.abs(fps - 59.94) < 0.05 ? ';' : ':';

  if (compact && hh === 0) {
    return `${pad2(mm)}:${pad2(ss)}${sep}${pad2(ff)}`;
  }
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}${sep}${pad2(ff)}`;
}

/**
 * Format duration for thumbnail chips (e.g. `1:24`, `14:08`, `1:02:11`)
 */
export function formatDurationShort(msOrSec, isMs = true) {
  const sec = isMs ? Math.floor((Number(msOrSec) || 0) / 1000) : Math.floor(Number(msOrSec) || 0);
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const s = sec % 60;
  const m = Math.floor(sec / 60) % 60;
  const h = Math.floor(sec / 3600);
  if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
  return `${m}:${pad2(s)}`;
}

/**
 * Format file bytes to human-readable string (e.g. `1.42 GB`, `38.6 MB`)
 */
export function formatBytes(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = b;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
}

/**
 * Classify video resolution label from pixel dimensions
 */
export function classifyResolution(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w || !h) return { label: 'VIDEO', tier: 'sd', dims: '' };
  const longSide = Math.max(w, h);
  const shortSide = Math.min(w, h);
  const vertical = h > w;
  const suffix = vertical ? ' 9:16' : '';
  const dims = `${w}×${h}`;

  if (longSide >= 7000 || shortSide >= 4000) return { label: `8K${suffix}`, tier: 'uhd', dims, vertical };
  if (longSide >= 3600 || shortSide >= 2000) return { label: `4K UHD${suffix}`, tier: 'uhd', dims, vertical };
  if (longSide >= 2400 || shortSide >= 1350) return { label: `2.5K${suffix}`, tier: 'uhd', dims, vertical };
  if (longSide >= 1800 || shortSide >= 1000) return { label: `1080p${suffix}`, tier: 'fhd', dims, vertical };
  if (longSide >= 1200 || shortSide >= 680) return { label: `720p${suffix}`, tier: 'sd', dims, vertical };
  return { label: `${shortSide}p${suffix}`, tier: 'sd', dims, vertical };
}

/**
 * Relative timestamp label (`just now`, `4m ago`, `2h ago`, `Dec 8`)
 */
export function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 45) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Extract a Google Drive File ID from any common Drive URL or bare ID string
 */
export function parseDriveFileId(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // Bare ID (25-60 base64url-ish chars)
  if (/^[a-zA-Z0-9_-]{18,80}$/.test(raw)) return raw;

  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const pathMatch =
      /\/file\/d\/([a-zA-Z0-9_-]{15,})/.exec(u.pathname) ||
      /\/d\/([a-zA-Z0-9_-]{15,})/.exec(u.pathname);
    if (pathMatch) return pathMatch[1];

    const idParam = u.searchParams.get('id') || u.searchParams.get('fileId');
    if (idParam && /^[a-zA-Z0-9_-]{15,}$/.test(idParam)) return idParam;

    const stateParam = u.searchParams.get('state');
    if (stateParam) {
      const parsed = JSON.parse(stateParam);
      if (Array.isArray(parsed.ids) && parsed.ids[0]) return parsed.ids[0];
      if (typeof parsed.ids === 'string' && parsed.ids) return parsed.ids.split(',')[0].trim();
    }
  } catch {
    // Fallback regex
    const m = /\/d\/([a-zA-Z0-9_-]{15,})/.exec(raw);
    if (m) return m[1];
  }
  return null;
}

export function getInitials(name) {
  const clean = (name || 'R').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

/**
 * Parse user-typed time strings (`90`, `1:24`, `01:24.5`, `01:02:15`, `00:08:06:12`)
 * into seconds. Returns null if unparseable.
 */
export function parseTimecodeInput(raw, fps = 24) {
  if (raw == null) return null;
  const s = String(raw).trim().replace(/;/g, ':');
  if (!s) return null;
  if (/^\d+(\.\d+)?s?$/i.test(s)) {
    return Math.max(0, parseFloat(s));
  }
  const parts = s.split(':').map((p) => p.trim());
  if (parts.some((p) => p === '' || Number.isNaN(Number(p)))) return null;
  const nums = parts.map(Number);
  if (nums.length === 2) {
    // MM:SS
    return Math.max(0, nums[0] * 60 + nums[1]);
  }
  if (nums.length === 3) {
    // Heuristic: if last segment < fps and formatted 2-digit and user typed MM:SS:FF?
    // Treat as MM:SS:FF when first part < 24 and 3rd part < ceil(fps) if 3rd matches frames?
    // Standard video viewers type HH:MM:SS (e.g. 1:05:20), while DriveFrame displays MM:SS:FF.
    // Interpret HH:MM:SS when string has no leading 00 or nums[0] > 0; wait: standard MM:SS:FF when duration < 1h handled by caller.
    return Math.max(0, nums[0] * 3600 + nums[1] * 60 + nums[2]);
  }
  if (nums.length === 4) {
    // HH:MM:SS:FF
    const nominal = Math.max(1, fps || 24);
    return Math.max(0, nums[0] * 3600 + nums[1] * 60 + nums[2] + nums[3] / nominal);
  }
  return null;
}

