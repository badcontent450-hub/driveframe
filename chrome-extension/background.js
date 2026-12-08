const DEFAULT_APP_URL = 'https://badcontent450-hub.github.io/driveframe/';

function extractDriveId(urlStr) {
  if (!urlStr) return null;
  const m =
    /\/file\/d\/([a-zA-Z0-9_-]{15,})/.exec(urlStr) ||
    /\/d\/([a-zA-Z0-9_-]{15,})/.exec(urlStr) ||
    /[?&]id=([a-zA-Z0-9_-]{15,})/.exec(urlStr);
  return m ? m[1] : null;
}

function extractResourceKey(urlStr) {
  if (!urlStr) return null;
  const m = /[?&]resourcekey=([a-zA-Z0-9_-]+)/i.exec(urlStr);
  return m ? m[1] : null;
}

async function getAppUrl() {
  const { driveframeUrl } = await chrome.storage.sync.get({ driveframeUrl: DEFAULT_APP_URL });
  let u = (driveframeUrl || DEFAULT_APP_URL).trim();
  if (!u.endsWith('/')) u += '/';
  return u;
}

async function openInDriveFrame(fileId, resourceKey = null) {
  const base = await getAppUrl();
  const stateObj = {
    ids: [fileId],
    action: 'open',
    resourceKeys: resourceKey ? { [fileId]: resourceKey } : {},
  };
  const target = `${base}?state=${encodeURIComponent(JSON.stringify(stateObj))}`;
  chrome.tabs.create({ url: target });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'driveframe-open-link',
      title: 'Open with DriveFrame (4K Review)',
      contexts: ['link'],
      targetUrlPatterns: ['https://drive.google.com/*'],
    });
    chrome.contextMenus.create({
      id: 'driveframe-open-page',
      title: 'Review this video in DriveFrame (4K)',
      contexts: ['page', 'video'],
      documentUrlPatterns: ['https://drive.google.com/*'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const candidate = info.linkUrl || info.pageUrl || tab?.url || '';
  const id = extractDriveId(candidate);
  if (id) {
    openInDriveFrame(id, extractResourceKey(candidate));
  } else {
    getAppUrl().then((base) => chrome.tabs.create({ url: base }));
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'OPEN_FILE' && msg.fileId) {
    openInDriveFrame(msg.fileId, msg.resourceKey || null).then(() => sendResponse({ ok: true }));
    return true;
  }
});
