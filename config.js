/**
 * DriveFrame Configuration
 *
 * `googleClientId` is a public OAuth 2.0 Web Client identifier (NOT a secret).
 * Never paste a client_secret into any browser-side file.
 *
 * `shareRelayUrl` is your optional self-hosted Google Apps Script Web App URL
 * (https://script.google.com/macros/s/.../exec) deployed inside your own Google
 * Drive account for no-login real-time public commenting. You can also paste it
 * directly inside the app's Share dialog.
 */
window.DRIVEFRAME_CONFIG = {
  googleClientId: '706514498132-2pm7o5kemtp06q9eeeq43dubmgndf8p3.apps.googleusercontent.com',
  googleAppId: '',
  shareRelayUrl: '',
  defaultFps: 24,
  reviewFolderName: 'DriveFrame_Reviews',
  appName: 'DriveFrame',
};
