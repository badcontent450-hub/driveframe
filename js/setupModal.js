/**
 * Interactive "Connect Google Drive & Enable 'Open with'" Setup Wizard Modal
 */

import { state, saveClientId, showToast, STORAGE_KEYS, emit } from './state.js';
import { signInGoogle, signOutGoogle, isSignedIn } from './driveApi.js';
import { syncTokenToServiceWorker } from './streamEngine.js';

export function getCanonicalAppUrl() {
  const u = new URL(location.href);
  u.search = '';
  u.hash = '';
  if (!u.pathname.endsWith('/') && !u.pathname.endsWith('.html')) {
    u.pathname += '/';
  }
  return u.toString().replace(/(?:index|login)\.html$/, '');
}

export function openSetupModal(initialTab = 'connect') {
  if (window.DRIVEFRAME_SIMPLE_AUTH) return;
  const modal = document.getElementById('setupModal');
  if (!modal) return;
  modal.classList.remove('hidden');

  const originVal = document.getElementById('copyOriginVal');
  const openUrlVal = document.getElementById('copyOpenUrlVal');
  const bmVal = document.getElementById('copyBookmarkletVal');
  const appUrl = getCanonicalAppUrl();

  if (originVal) originVal.textContent = location.origin;
  if (openUrlVal) openUrlVal.textContent = appUrl;
  if (bmVal) {
    bmVal.textContent = `javascript:(function(){var m=location.href.match(/\\/d\\/([a-zA-Z0-9_-]{15,})/)||location.href.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);if(!m){alert('Open a Google Drive video first.');return;}window.open('${appUrl}?fileId='+m[1],'_blank');})();`;
  }

  const cidInput = document.getElementById('oauthClientIdInput');
  if (cidInput) cidInput.value = state.clientId || '';

  const installChk = document.getElementById('includeInstallScopeChk');
  if (installChk) installChk.checked = state.includeInstallScope;

  document.getElementById('signOutDriveBtn')?.classList.toggle('hidden', !isSignedIn());
  switchWizardTab(initialTab);
}

export function closeSetupModal() {
  document.getElementById('setupModal')?.classList.add('hidden');
}

function switchWizardTab(tab) {
  document.querySelectorAll('#setupModal .wizard-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.getElementById('wizardTabConnect')?.classList.toggle('hidden', tab !== 'connect');
  document.getElementById('wizardTabOpenwith')?.classList.toggle('hidden', tab !== 'openwith');
  document.getElementById('wizardTabExtension')?.classList.toggle('hidden', tab !== 'extension');
}

export function initSetupModal() {
  const modal = document.getElementById('setupModal');
  document.getElementById('closeSetupModalBtn')?.addEventListener('click', closeSetupModal);
  document.getElementById('setupModalDoneBtn')?.addEventListener('click', closeSetupModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeSetupModal();
  });

  document.querySelectorAll('#setupModal .wizard-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchWizardTab(btn.dataset.tab));
  });

  // One-click copy buttons
  document.querySelectorAll('#setupModal .copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      const text = target?.textContent || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = 'Copied ✓';
        setTimeout(() => (btn.textContent = orig), 1400);
      } catch {
        prompt('Copy value:', text);
      }
    });
  });

  document.getElementById('includeInstallScopeChk')?.addEventListener('change', (e) => {
    state.includeInstallScope = Boolean(e.target.checked);
    localStorage.setItem(STORAGE_KEYS.includeInstallScope, state.includeInstallScope ? '1' : '0');
  });

  document.getElementById('saveAndSignInBtn')?.addEventListener('click', async () => {
    const cid = (document.getElementById('oauthClientIdInput')?.value || '').trim();
    if (!cid || !cid.includes('.apps.googleusercontent.com')) {
      showToast('Paste a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com', 'warn', 4200);
      return;
    }
    saveClientId(cid);
    const btn = document.getElementById('saveAndSignInBtn');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Signing in…';
    try {
      await signInGoogle({ prompt: 'consent' });
      await syncTokenToServiceWorker();
      closeSetupModal();
      showToast(`Connected to Google Drive as ${state.user?.email || state.user?.name || 'you'}!`, 'success');
      emit('drive:connected');
    } catch (err) {
      showToast(`Google Sign-In failed: ${err.message}`, 'error', 5200);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  document.getElementById('signOutDriveBtn')?.addEventListener('click', async () => {
    signOutGoogle();
    await syncTokenToServiceWorker();
    closeSetupModal();
    showToast('Signed out of Google Drive.', 'info');
  });

  document.getElementById('copyShareSetupLinkBtn')?.addEventListener('click', async () => {
    const cid = (document.getElementById('oauthClientIdInput')?.value || state.clientId || '').trim();
    const u = new URL(getCanonicalAppUrl());
    if (cid) u.searchParams.set('client_id', cid);
    try {
      await navigator.clipboard.writeText(u.toString());
      showToast('Copied pre-configured DriveFrame link!', 'success');
    } catch {
      prompt('Copy app link:', u.toString());
    }
  });

  // Shortcuts modal
  const sModal = document.getElementById('shortcutsModal');
  document.getElementById('shortcutsBtn')?.addEventListener('click', () => sModal?.classList.remove('hidden'));
  document.getElementById('closeShortcutsBtn')?.addEventListener('click', () => sModal?.classList.add('hidden'));
  sModal?.addEventListener('click', (e) => {
    if (e.target === sModal) sModal.classList.add('hidden');
  });
}
