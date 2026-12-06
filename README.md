# ADOS

ADOS is a free, ADHD-friendly task organizer and planner. It is a local-first web app that can be installed as a progressive web app (PWA) or packaged as an Android app.

## Azure migration status

The Azure frontend is available at [ADOS on Azure](https://kind-pond-0d7c21c1e.6.azurestaticapps.net/). Select the ADOS emblem to open **Settings → Task sync** and sign in with the same account on each device. The Azure task API and client have been tested for two-way browser/Android sync and simultaneous task creation in two browser tabs. Concurrent conflicting edits can be recovered with **Keep both versions**. Older clients and previously queued operations do not have the new conflict-detection information.

`infra/backend.bicep` provisions the Function App, Cosmos DB, managed identity, and monitoring; `infra/reminders.bicep` provisions the reminder Key Vault access. Browser background delivery remains unverified. The current app no longer depends on the Firebase SDK; the legacy Firebase site, backend, and data remain in place. Local browser storage is specific to its origin, so tasks stored only at a previous hosting address do not transfer automatically. Keep the old copy until its data can be transferred; the legacy calendar export does not include completed or undated tasks.

The Android app uses local notifications rather than Firebase Cloud Messaging. A background reminder was delivered on a test device; changes made on another device cannot update Android reminders until it synchronizes. Older installations may still have registrations in the retained legacy reminder service.

The experimental AI helper, Pal, keeps source notes and extracted document text in your Azure account. Open Materials inside Pal to upload files and manage saved source notes and materials. The separate Pal's Notes tab lets you create multiple synced notebooks. In Notes and voice, Ask Pal, and Search the public web, select a notebook and use Save to notebook to keep a note or an answer with its source excerpts or links. Notebook selections stay synchronized across these sections. Save note separately keeps the text as a source note; saving to a notebook leaves the draft in place. Existing source materials remain separate. Remove a notebook's entries before deleting the notebook. Pal can search saved notebook entries alongside source materials. Transcription, OCR and answers from saved material run on-device after model downloads. Public search is separate: only the manually entered public question is sent to Groq and Exa, so do not enter private information there. Search links come from provider results and should be checked independently. Pal retrieves short extracts rather than maintaining a full generative conversation.

Uploads are limited to 10 MB, PDF documents to 20 pages, and OCR to English. Images in Word documents are not scanned, and images on PDF pages that already contain text may be missed. Originals and recordings are not retained. Pal's Notes supports up to 30 notebooks and 100 total notebook entries; notes, materials and notebooks share a 900 KB account storage limit. The API reads `GROQ_API_KEY` from the `groq-ados` Azure Key Vault secret; Groq and Exa usage is subject to their current limits and pricing.

## Features

- Capture tasks with dates, reminder times, and categories.
- Organize work in Today, Planner, and All Tasks views.
- Unfinished dated tasks move to the current day when their day has passed; completed and undated tasks stay put. Reminder times are retained.
- Choose from four light themes or a dark theme inspired by Garden.
- Get in-app reminders while ADOS is open.
- Install the app on supported desktop and mobile browsers; the app shell is cached for offline use.
- Install the Android APK directly; tasks and preferences remain on the device.
- Import and export calendar events with `.ics` files. Events with UIDs over 1,024 characters are skipped so imported tasks remain compatible with sync.
- **Optionally connect Google Calendar**: dated ADOS tasks sync to the primary calendar, while Google-only events are shown read-only.
- Browser Web Push uses an Azure-backed schedule but delivery is unverified. Android uses local notifications; existing legacy clients may still use Firebase.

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

### Firebase Hosting

The existing Firebase Hosting configuration is retained for legacy clients. Do not deploy the Azure build over it without planning how to transfer browser-local tasks. The retained legacy `auth.js` and `firebase-config.js` are not used by the current build; rebuilding that legacy client requires its former Firebase dependencies. `ados.com` is parked for sale and should not be used unless you own it.

## Android app

The Android project uses Capacitor 8, which compiles its Android modules for Java 21. Install Node.js 22+, JDK 21+, Android Studio, and the Android SDK required by the generated Gradle project. If `JAVA_HOME` or `ANDROID_HOME` is set, make sure each points to a valid installed location. In Android Studio, set **Settings → Build, Execution, Deployment → Build Tools → Gradle → Gradle JDK** to JDK 21 as well; the IDE may use a different JDK than your terminal. From the project directory:

```sh
npm install
npm run android:debug
```

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. It is signed with the local Android debug key for direct testing; a release APK needs a private release signing key and should not be signed with the debug key. To open the project in Android Studio, open the `android/` directory.

### Google Calendar sign-in on Android

The Android sign-in plugin uses a **Web application** OAuth client ID. ADOS uses `DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID`, which may differ from the PWA's `DAYLIGHT_GOOGLE_CLIENT_ID`. Both are public client IDs; never put a client secret in this file.

Google Cloud must also have an **Android** OAuth client in the same project, registered for package `com.ados.organizer` and the APK signing certificate SHA-1. For the current debug build, the SHA-1 is `3F:6E:D3:C2:96:E3:7E:46:76:B9:4C:65:FB:4F:9F:A8:71:5B:01:9B`. Release builds need their own Android OAuth client for the release signing certificate.

The current Android build does not require `google-services.json` or Firebase Authentication. Google Calendar still requires the separate Google Cloud OAuth clients described above.

In the app, select the ADOS emblem and go to **Settings → Connect Google** to sign in. See [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md) for details.

### Push notifications

The Azure browser app registers standard Web Push subscriptions and schedules after sign-in and notification permission. Browser-vendor push infrastructure delivers messages; Chrome uses Google infrastructure without an app Firebase project or SDK. Schedules reflect changes from other devices only after this browser synchronizes. Background delivery has not been verified and may not work.

The development Android app schedules reminders locally after notification permission is granted; it may need exact-alarm permission for timely delivery.

The legacy Firebase implementation and its setup are described in [Push notification setup](./PUSH_NOTIFICATIONS_SETUP.md); its integration smoke test does not validate the Azure reminder path.

## Google Calendar

Google sign-in is optional and disabled until you configure an OAuth client ID. Follow [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md).

`google-calendar-config.js` contains public OAuth client IDs only. Never put a client secret or other private credential in this static app. For GitHub Pages, authorize the site's origin (for example, `https://<username>.github.io`) in Google Cloud; do not include the repository path.

## Privacy and data

Tasks and theme preferences are stored locally. The Azure client synchronizes signed-in tasks to Azure. If browser push notifications are enabled, incomplete task titles and due times are sent to Azure for scheduled delivery. Legacy clients may still send reminder schedules to Firebase. In-app reminders also appear while ADOS is open. If Google Calendar is connected, dated tasks are sent to the connected Google account; the short-lived access token stays in memory and is not saved.

Rollover happens on the device while ADOS is open or when it is reopened, using the device's local date. Google Calendar and push reminder schedules update when the app can sync; they do not roll over independently while the app is closed.

## Contributing

The web app is plain HTML, CSS, and JavaScript. Before submitting changes, check JavaScript syntax:

```sh
node --check app.js
node --check service-worker.js
```

No license has been selected yet, so this repository currently has no license for reuse or redistribution.
