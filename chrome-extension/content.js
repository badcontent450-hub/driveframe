/**
 * Injects a crisp, non-intrusive "Review in DriveFrame 4K" button when viewing
 * a file inside drive.google.com (/file/d/<FILE_ID>/...).
 */
(() => {
  const BTN_ID = 'driveframe-open-pill';

  function getCurrentFileInfo() {
    const url = location.href;
    const m = /\/file\/d\/([a-zA-Z0-9_-]{15,})/.exec(url) || /[?&]id=([a-zA-Z0-9_-]{15,})/.exec(url);
    if (!m) return null;
    const rk = /[?&]resourcekey=([a-zA-Z0-9_-]+)/i.exec(url);
    return { fileId: m[1], resourceKey: rk ? rk[1] : null };
  }

  function syncButton() {
    const info = getCurrentFileInfo();
    let btn = document.getElementById(BTN_ID);

    if (!info) {
      if (btn) btn.remove();
      return;
    }

    if (!btn) {
      btn = document.createElement('button');
      btn.id = BTN_ID;
      btn.type = 'button';
      Object.assign(btn.style, {
        position: 'fixed',
        bottom: '22px',
        right: '22px',
        zIndex: '2147483640',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '8px',
        height: '38px',
        padding: '0 14px',
        borderRadius: '10px',
        border: '1px solid rgba(255,255,255,0.18)',
        background: 'rgba(14, 17, 23, 0.92)',
        backdropFilter: 'blur(14px)',
        color: '#F2F4F8',
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
        fontSize: '12.5px',
        fontWeight: '600',
        letterSpacing: '-0.01em',
        cursor: 'pointer',
        boxShadow: '0 10px 30px rgba(0,0,0,0.55)',
        transition: 'transform 120ms ease, border-color 120ms ease',
      });
      btn.innerHTML = `
        <span style="width:8px;height:8px;border-radius:50%;background:#2F9BFF;display:inline-block;"></span>
        <span>Review in DriveFrame</span>
        <span style="font-family:monospace;font-size:10px;color:#FBBF24;background:rgba(245,158,11,0.16);padding:1px 5px;border-radius:4px;">4K</span>
      `;
      btn.addEventListener('mouseenter', () => {
        btn.style.transform = 'translateY(-1px)';
        btn.style.borderColor = 'rgba(47,155,255,0.65)';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.transform = '';
        btn.style.borderColor = 'rgba(255,255,255,0.18)';
      });
      btn.addEventListener('click', () => {
        const cur = getCurrentFileInfo();
        if (cur) chrome.runtime.sendMessage({ type: 'OPEN_FILE', ...cur });
      });
      document.body.appendChild(btn);
    }
  }

  // Google Drive is an SPA — observe URL changes smoothly
  let lastHref = '';
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      syncButton();
    }
  }, 500);
  syncButton();
})();
