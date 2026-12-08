/**
 * DriveFrame Configuration
 *
 * `googleClientId` is a public OAuth 2.0 Web Client identifier (NOT a secret).
 * Never paste a client_secret into any browser-side file.
 *
 * `googleApiKey` (optional) is a read-only, domain-restricted Google Cloud
 * Browser API Key (locked to https://badcontent450-hub.github.io/* and Google
 * Drive API only). Enables zero-login direct 4K/1080p <video> streaming for
 * public share links, bypassing Google Drive's /preview anonymous play limit.
 *
 * `shareRelayUrl` is your optional self-hosted Google Apps Script Web App URL
 * (https://script.google.com/macros/s/.../exec) deployed inside your own Google
 * Drive account for no-login real-time public commenting.
 */
window.DRIVEFRAME_CONFIG = {
  googleClientId: '706514498132-2pm7o5kemtp06q9eeeq43dubmgndf8p3.apps.googleusercontent.com',
  googleApiKey: '',
  googleAppId: '',
  shareRelayUrl: '',
  defaultFps: 24,
  reviewFolderName: 'DriveFrame_Reviews',
  appName: 'DriveFrame',
};
