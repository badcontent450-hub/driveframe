const DEFAULT_APP_URL = 'https://badcontent450-hub.github.io/driveframe/';
const inp = document.getElementById('appUrl');
const msg = document.getElementById('msg');

chrome.storage.sync.get({ driveframeUrl: DEFAULT_APP_URL }, ({ driveframeUrl }) => {
  inp.value = driveframeUrl || DEFAULT_APP_URL;
});

document.getElementById('saveBtn').addEventListener('click', () => {
  const val = (inp.value || DEFAULT_APP_URL).trim();
  chrome.storage.sync.set({ driveframeUrl: val }, () => {
    msg.textContent = 'Saved ✓';
    setTimeout(() => (msg.textContent = ''), 1800);
  });
});

document.getElementById('openBtn').addEventListener('click', () => {
  const val = (inp.value || DEFAULT_APP_URL).trim();
  chrome.tabs.create({ url: val });
});
