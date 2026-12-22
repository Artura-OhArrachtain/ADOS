# ADOS

ADOS is a free, ADHD-friendly task organizer and planner. It is a local-first web app that can be installed as a progressive web app (PWA) or packaged as an Android app.

## Azure migration status

The Azure frontend is available at [ADOS on Azure](https://kind-pond-0d7c21c1e.6.azurestaticapps.net/). Select the ADOS emblem to open **Settings → Google account** and sign in with the same Google account on each device. The Azure task API and client have been tested for two-way browser/Android sync and simultaneous task creation in two browser tabs. Concurrent conflicting edits can be recovered with **Keep both versions**. Older clients and previously queued operations do not have the new conflict-detection information.

`infra/backend.bicep` provisions the Function App, Cosmos DB, managed identity, and monitoring; `infra/reminders.bicep` provisions the reminder Key Vault access. Browser background delivery remains unverified. The legacy Firebase Hosting site has been disabled, its stored versions deleted, and its Firestore database removed. The default Hosting site record and Google Cloud project remain because the project also supports Google Calendar sign-in. Browser-local data is specific to its origin and does not transfer automatically.

The Android app uses local notifications. A background reminder was delivered on a test device; changes made on another device cannot update Android reminders until it synchronizes.

The experimental AI helper, Pal, keeps source notes and extracted document text in your Azure account. Open Materials inside Pal to upload files and manage saved source notes and materials. The separate Pal's Notes tab lets you create multiple synced notebooks. In Notes and voice, Ask Pal, and Search the public web, select a notebook and use Save to notebook to keep a note or an answer with its source excerpts or links. Notebook selections stay synchronized across these sections. Save note separately keeps the text as a source note; saving to a notebook leaves the draft in place. Existing source materials remain separate. Remove a notebook's entries before deleting the notebook. Pal can search saved notebook entries alongside source materials. Transcription, OCR and answers from saved material run on-device after model downloads. Public search is separate: only the manually entered public question is sent to Groq and Exa, so do not enter private information there. Search links come from provider results and should be checked independently. Pal retrieves short extracts rather than maintaining a full generative conversation.

Uploads are limited to 10 MB, PDF documents to 20 pages, and OCR to English. Images in Word documents are not scanned, and images on PDF pages that already contain text may be missed. Voice recordings are limited to one minute and transcribed locally with a multilingual Whisper base model (about 80 MB to download). Choose the spoken language; accuracy and speed vary and the result should be reviewed. Originals and recordings are not retained. Pal's Notes supports up to 30 notebooks and 100 total notebook entries; notes, materials and notebooks share a 900 KB account storage limit. The API reads `GROQ_API_KEY` from the `groq-ados` Azure Key Vault secret; Groq and Exa usage is subject to their current limits and pricing.

## Features

- Capture tasks with dates, reminder times, and categories.
- Organize work in Today, Planner, and All Tasks views.
- Unfinished dated tasks move to the current day when their day has passed; completed and undated tasks stay put. Reminder times are retained.
- Choose from four light themes, a dark theme inspired by Garden, or custom background and button colors. Custom button colors must contrast with white text.
- View seven-day completion and overdue-rollover activity in Insights at the bottom of Today. Counts reflect actions recorded on this device only, not imported or past activity; each task counts once per day per measure. Older than 90 days is pruned when new activity is recorded.
- Get in-app reminders while ADOS is open.
- Install the app on supported desktop and mobile browsers; the app shell is cached for offline use.
- Install the Android APK directly; tasks and preferences remain on the device.
- Import and export calendar events with `.ics` files. Events with UIDs over 1,024 characters are skipped so imported tasks remain compatible with sync.
- Export and import a JSON backup of all tasks, saved Pal materials, notebooks, entries and sources from Settings. Sign in first. JSON backups are unencrypted and contain private data; store them securely. Original uploads and unsaved drafts are not included. Imports merge into the signed-in account and keep existing items with matching IDs.
- Sign in to task sync with Google. Email-code sign-in is no longer available in the current client. Data in an older email-code account must be exported from an older ADOS version and imported after signing in with Google; accounts are not automatically merged.
- **Optionally connect Google Calendar**: dated ADOS tasks sync to the primary calendar, while Google-only events are shown read-only. A local event snapshot and all ADOS task changes remain available while the connection is interrupted.
- Browser Web Push uses an Azure-backed schedule but delivery is unverified. Android uses local notifications.

## 🆕 New: SVG Optimizations

All app icons have been converted from PNG to SVG format for better performance:
- Icons are now resolution-independent and scale sharply on all displays
- File sizes reduced by ~99% (e.g., icon-512.png: 502KB → icon-512.svg: 2KB)
- App loads faster with smaller icon files

## Run locally

Build the browser assets with Node.js 22+ and serve the generated `www` directory:

```sh
npm run build:web
python3 -m http.server 8000 --bind 127.0.0.1 --directory www
```

Open <http://127.0.0.1:8000>. A local web server is required for PWA service-worker features; opening `index.html` directly as a file will not enable them.

For production hosting, serve the built files over HTTPS.

## Android app

The Android project uses Capacitor 8, which compiles its Android modules for Java 21. The biometric-auth plugin and Capacitor Android module both require Java 21; lowering either `sourceCompatibility` or `targetCompatibility` to Java 17 is unsupported. Install Node.js 22+, JDK 21+, Android Studio, and the Android SDK required by the generated Gradle project. If `JAVA_HOME` or `ANDROID_HOME` is set, make sure each points to a valid installed location.

`npm run android:debug` checks `JAVA_HOME`, common JDK installation folders, and Android Studio's bundled JBR, then runs Gradle with the first Java 21+ installation it finds. In Android Studio, set **Settings → Build, Execution, Deployment → Build Tools → Gradle → Gradle JDK** to JDK 21 as well; the IDE may use a different JDK than your terminal. After changing the Gradle JDK, use **File → Sync Project with Gradle Files** before building. From the project directory:

```sh
npm install
npm run android:debug
```

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. It is signed with the local Android debug key for direct testing; a release APK needs a private release signing key and should not be signed with the debug key. To open the project in Android Studio, open the `android/` directory.

### Google Calendar sign-in on Android

The Android sign-in plugin uses a **Web application** OAuth client ID. ADOS uses `DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID`, which may differ from the PWA's `DAYLIGHT_GOOGLE_CLIENT_ID`. Both are public client IDs; never put a client secret in this file.

Google Cloud must also have an **Android** OAuth client in the same project, registered for package `com.ados.organizer` and the installed APK's signing certificate SHA-1. Check the actual APK with `apksigner verify --print-certs android/app/build/outputs/apk/debug/app-debug.apk`. GitHub Actions debug builds use the runner's debug key, which can differ between builds; register the fingerprint of each installed build or use a consistently signed build. Release builds need their own Android OAuth client for the release signing certificate.

The current Android build does not require `google-services.json` or Firebase Authentication. Google task sign-in uses Google Cloud OAuth clients; Calendar access additionally requests its own optional Calendar scope.

In the app, select the ADOS emblem and go to **Settings → Google account → Connect Google Calendar** to grant optional Calendar access. See [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md) for details.

### Push notifications

The Azure browser app registers standard Web Push subscriptions and schedules after sign-in and notification permission. Browser-vendor push infrastructure delivers messages; Chrome uses Google infrastructure without an app Firebase project or SDK. Schedules reflect changes from other devices only after this browser synchronizes. Background delivery has not been verified and may not work.

The development Android app schedules reminders locally after notification permission is granted; it may need exact-alarm permission for timely delivery. Notifications use the ADOS logo, with a simplified monochrome status-bar icon as required by Android.

## Google Calendar

Task sync uses Google sign-in. Optional Google Calendar access is disabled until you configure an OAuth client ID. Follow [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md).

`google-calendar-config.js` contains public OAuth client IDs only. Never put a client secret or other private credential in this static app. For GitHub Pages, authorize the site's origin (for example, `https://<username>.github.io`) in Google Cloud; do not include the repository path.

## Privacy and data

Tasks and theme preferences are stored locally. The Azure client synchronizes signed-in tasks to Azure. If browser push notifications are enabled, incomplete task titles and due times are sent to Azure for scheduled delivery. In-app reminders also appear while ADOS is open. If Google Calendar is connected, dated tasks are sent to the connected Google account; the short-lived access token stays in memory and is not saved.

Rollover happens on the device while ADOS is open or when it is reopened, using the device's local date. Google Calendar and push reminder schedules update when the app can sync; they do not roll over independently while the app is closed.

JSON restore validates the backup before merging. Pal content is merged on Azure first; tasks are then saved locally and queued for sync. If the second step fails, retry the same backup safely: matching IDs are kept.

Insights history is stored locally per account (or guest), does not sync, and is not included in JSON backups. Moving a guest task to an account does not move its history. Rollover counts record the day this device moved a task forward, not every day it was overdue.

Task changes are saved on the device and retried when sync can reconnect. Temporary network and server failures use a retry delay that grows from 5 to 60 seconds; reconnecting or returning to the app also triggers a retry. The app must be open, and an expired sign-in or a conflict requires your attention. Android requires signing in again after reopening the app. Pal changes are not queued offline.

## Contributing

The app uses HTML, CSS, JavaScript and gradually adopted TypeScript. Build and type-check the browser assets and run the tests with:

```sh
npm run build:web
node --test scripts/*.test.mjs scripts/*.test.cjs azure-backend/test/*.test.js
```

Edit the source files, not `www/`: the build regenerates `www/` and discards changes made there. Write commit messages that say what changed (for example, "Exclude saved answers from Ask Pal search"). CI rejects tracked files larger than 1 MB.

### CI and deployment

GitHub Actions runs tests and builds a debug APK on pushes and pull requests. The APK is a temporary CI artifact, not a signed release. Azure deployment is a separate manually dispatched workflow; it does not deploy on push. Configure required reviewers and allowed branches on the GitHub `production` environment to enforce approval.

For web deployment, add the Static Web Apps deployment token as the `AZURE_STATIC_WEB_APPS_API_TOKEN` environment secret. For backend deployment, configure an Azure federated identity for the repository's `production` environment with access to the existing Function App, then add `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` environment secrets and `AZURE_RESOURCE_GROUP` and `AZURE_FUNCTION_APP` environment variables. The Function App also needs `GOOGLE_CLIENT_ID` set to the same public Web OAuth client ID configured in `google-calendar-config.js`; `infra/backend.bicep` provides the current ID by default. Do not commit credentials. Select **web**, **backend**, or **both** when starting the workflow; **both** deploys the backend first. The workflow and cloud permissions require verification in the repository before relying on them.

No license has been selected yet, so this repository currently has no license for reuse or redistribution.
