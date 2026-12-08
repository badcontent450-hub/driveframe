# DriveFrame — Direct 4K Video Review for Google Drive

A **Frame.io-style video review & annotation studio** that streams your **original 4K and 1080p videos straight from Google Drive** — zero re-uploading, zero compression, zero external server, and native Google Drive **"Open with"** support.

**Live App:** `https://badcontent450-hub.github.io/driveframe/`

---

## Features

- **Direct Google Drive Integration (Zero Re-Upload):** Browse **All Videos**, **My Drive folders**, **Shared Drives**, **Shared with me**, **Recent**, **Starred**, and **Reviewed** assets — or paste any `drive.google.com/file/d/...` link / File ID. Also supports drag-and-drop for local files & **Google Drive for Desktop** (`G:\My Drive\...`).
- **Original 4K & 1080p Byte-Range Playback:** A dedicated Service Worker (`sw.js`) intercepts same-origin video requests and streams HTTP **`206 Partial Content`** ranges straight from Google Drive API v3 (`files.get?alt=media`) with your `Authorization: Bearer` header. Multi-GB 4K MP4s start instantly without downloading the whole file into memory or losing quality. Includes automatic RAM-buffer and Google Drive proxy embed fallbacks for non-browser cinema codecs (e.g. ProRes/DNxHR).
- **Frame-by-Frame Precision Review:** `requestVideoFrameCallback` sync, clickable SMPTE `HH:MM:SS:FF` / Frame `#` / Seconds timecode readout, `23.976`–`60` fps selector, ±1 / ±10 frame stepping (`←` / `→` / `,` / `.`), **J / K / L** pro shuttle controls, **In / Out loop spans** (`I` / `O` / `P`), **100% / 200% / 400% zoom & pan** for 4K pixel inspection, and broadcast **safe-zone / 9:16 / 4:5 / 1:1 crop guides**.
- **Complete Vector Drawing & Annotations:** Resolution-independent normalized (`0..1`) coordinates stay pixel-locked across resizing, zooming, fullscreen, and 4K PNG exports:
  - Select / Move (`V`)
  - Freehand Pencil (`B`)
  - Translucent Area Highlighter (`H`)
  - Arrow Pointer (`A`) & Straight Line (`N`)
  - Circle / Ellipse (`G`, hold `Shift` for perfect circle)
  - Square / Rectangle (`R`, hold `Shift` for perfect square)
  - Spotlight Dim-Outside Focus (`S`)
  - Numbered Mistake Marker Pins (`X`)
  - Text Callout Badges (`T`)
  - Eraser (`E`), Undo/Redo (`Ctrl+Z` / `Ctrl+Y`), 6 broadcast ink colors, 4 stroke widths, and **auto-pause when you start drawing**.
- **Timestamp-Based Feedback & Cloud Sync to Your Drive:** Every comment, duration range (`In → Out`), threaded reply, resolve status, category tag, and vector drawing automatically saves into your own Google Drive inside **`DriveFrame_Reviews/review_<fileId>.json`** — plus optional 1-click **Push to Native Google Drive Comments**.
- **NLE & Editor Export Suite:**
  - Full-resolution **4K / 1080p Annotated PNG** frame snapshot (with SMPTE burn-in)
  - **Markdown Edit Sheet** (`.md`)
  - **Premiere Pro / DaVinci Resolve Markers** (`.csv`)
  - **CMX 3600 Resolve Markers** (`.edl`)
  - **JSON Backup & Import** (`.json`)
- **Native Google Drive “Open with” Integration:** Parses Google Drive's official `?state={"ids":["..."],"action":"open","resourceKeys":{}}` URL parameter, requests the `drive.install` OAuth scope, includes ready-to-upload transparent PNG app icons (`assets/icon-{16,32,64,128}.png`), **and** ships a Manifest V3 Chrome Extension (`chrome-extension/`) for instant 1-click launch inside `drive.google.com`.

---

## One-Time Setup: Connect Your Google Drive (90 seconds)

Because DriveFrame runs 100% client-side with zero backend server accessing your files, create a free personal OAuth 2.0 Web Client ID in Google Cloud Console:

1. Open [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) → click **Enable**.
2. Open [OAuth consent screen / Google Auth Platform](https://console.cloud.google.com/auth/overview) → choose **External**, name it **DriveFrame**, and add your Google email under **Test users**.
3. Open [Credentials](https://console.cloud.google.com/apis/credentials) → **Create Credentials → OAuth client ID → Web application**.
4. Under **Authorized JavaScript origins**, add:
   ```text
   https://badcontent450-hub.github.io
   ```
5. Open DriveFrame → click **Connect Google Drive** → paste your Client ID (`...apps.googleusercontent.com`) → **Save & Sign In**.
   *(Optional: save your public Client ID in [`config.js`](./config.js) so every browser gets 1-click sign-in automatically.)*

---

## Enable Native Google Drive “Open with → DriveFrame”

1. In the same Google Cloud project, open **APIs & Services → Google Drive API → [Drive UI integration](https://console.cloud.google.com/apis/api/drive.googleapis.com/drive_sdk)**.
2. Set **Application Name** to `DriveFrame` and upload the icons from `assets/icon-16.png`, `icon-32.png`, `icon-64.png`, `icon-128.png`.
3. Set **Open URL** to:
   ```text
   https://badcontent450-hub.github.io/driveframe/
   ```
4. Set **Secondary MIME Types**:
   ```text
   video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-msvideo,video/x-m4v,video/mpeg,video/ogg,video/3gpp
   ```
5. Set **Secondary File Extensions**:
   ```text
   mp4,mov,webm,mkv,avi,m4v,mpeg,mpg,ogv,3gp
   ```
6. Check **Shared drives support** → click **Submit**.
7. Sign in once inside DriveFrame (with the `drive.install` checkbox checked). Right-click any video in Google Drive → **Open with → DriveFrame**!
   *(To list publicly inside Google Drive’s **Connect more apps** dialog for other organizations, enable the **Google Workspace Marketplace SDK** in the same Cloud project.)*

### Instant Chrome Extension Alternative (`chrome-extension/`)
Don't want to wait for Google Drive's icon propagation? Load `chrome-extension/` unpacked in `chrome://extensions` (Developer mode ON) to immediately add a floating **Review in DriveFrame 4K** button inside every Google Drive video preview and a right-click **Open with DriveFrame** menu item.

---

## Optional Local Server

```bash
node server.mjs --port 4173
# Or with signed-in `gdrive` CLI bridge:
node server.mjs --port 4173 --gdrive-cli
```

---

## Public Share Links & No-Login Real-Time Commenting

Click **Share** on any Google Drive video to generate a unique public review link (`?fileId=…&rid=…&st=…&share=1`) that automatically sets Drive link sharing and includes **all existing comments, replies, and vector drawings**:

- **Instant Snapshot Mode (Zero Extra Setup):** Works right away — all existing comments & drawings are deflate-compressed inside `#snap=…` so anyone with the link watches the video and views every comment without logging in (and can click **Copy Reply Link** after adding notes).
- **Live No-Login Real-Time Mode (60-second Google Apps Script — Free, Zero External APIs):**
  1. In the **Share** dialog, click **Copy Script Code** (from [`google-apps-script/DriveFrameShareRelay.gs`](./google-apps-script/DriveFrameShareRelay.gs)).
  2. Open [script.google.com](https://script.google.com/home/start) → **New project** → paste into `Code.gs` → Save.
  3. Click **Deploy → New deployment → Web app** → **Execute as: Me** → **Who has access: Anyone** → Deploy & authorize.
  4. Paste the `/exec` URL into DriveFrame’s **Share** dialog → **Test & Save** *(one time — works for all videos)*.
  5. Anyone opening a shared link can now view the video, read all existing feedback, and post new comments, replies & drawings **without logging in** — auto-syncing directly into `DriveFrame_Reviews/review_<fileId>.json` every 4 seconds for everyone (including you).
