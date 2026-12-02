# ADOS

ADOS is a free, ADHD-friendly task organizer and planner. It is a local-first web app that can be installed as a progressive web app (PWA) or packaged as an Android app.

## Features

- Capture tasks with dates, reminder times, and categories.
- Organize work in Today, Planner, and All Tasks views.
- Choose from four light themes.
- Get in-app reminders while ADOS is open.
- Install the app on supported desktop and mobile browsers; the app shell is cached for offline use.
- Install the Android APK directly; tasks and preferences remain on the device.
- Import and export calendar events with `.ics` files.
- **Optionally connect Google Calendar**: dated ADOS tasks sync to the primary calendar, while Google-only events are shown read-only.

## 🆕 New: SVG Optimizations

All app icons have been converted from PNG to SVG format for better performance:
- Icons are now resolution-independent and scale sharply on all displays
- File sizes reduced by ~99% (e.g., icon-512.png: 502KB → icon-512.svg: 2KB)
- App loads faster with smaller icon files

## Run locally

You need Python 3 to serve the static files locally:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://127.0.0.1:8000>. A local web server is required for PWA service-worker features; opening `index.html` directly as a file will not enable them.

For production hosting, serve the files over HTTPS. The browser version remains dependency-free.

## Android app

The Android project uses Capacitor. Install Node.js 22+, JDK 17+, Android Studio, and the Android SDK required by the generated Gradle project. If `JAVA_HOME` or `ANDROID_HOME` is set, make sure each points to a valid installed location. From the project directory:

```sh
npm install
npm run android:debug
```

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. It is signed with the local Android debug key for direct testing; a release APK needs a private release signing key and should not be signed with the debug key. To open the project in Android Studio, open the `android/` directory.

### Google Calendar sign-in on Android

Google Calendar sign-in on Android uses **two** OAuth client IDs:

1. **Web/PWA client ID** (same as browser version) - configured in `google-calendar-config.js`
2. **Android client ID** - must be created in Google Cloud Console with the app's SHA-1 certificate fingerprint

To enable Google Calendar sign-in on Android:

1. In Google Cloud Console, create a **second** OAuth client ID for an **Android application**:
   - Package name: `com.ados.organizer`
   - **SHA-1 certificate fingerprint**: Run `keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android -keypass android` after the first build. For debug: `3F:6E:D3:C2:96:E3:7E:46:76:B9:4C:65:FB:4F:9F:A8:71:5B:01:9B`
   - Name it "ADOS Android"

2. The native sign-in plugin uses the Web client ID from `google-calendar-config.js`; the Android client is registered in Google Cloud to verify the app identity.

3. The APK can be built without Google credentials, but Google sign-in stays disabled until the OAuth client is configured.

4. In the app, go to **Planner → Connect Google** to sign in.

## Google Calendar

Google sign-in is optional and disabled until you configure an OAuth client ID. Follow [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md).

`google-calendar-config.js` contains only the public OAuth client ID. Never put a client secret or other private credential in this static app. For GitHub Pages, authorize the site's origin (for example, `https://<username>.github.io`) in Google Cloud; do not include the repository path.

## Privacy and data

Tasks and theme preferences are stored in the browser's local storage and are not backed up or shared between devices automatically. In-app reminders only appear while the app is open. If Google Calendar is connected, dated tasks are sent to the connected Google account; the short-lived access token stays in memory and is not saved.

## Contributing

The web app is plain HTML, CSS, and JavaScript. Before submitting changes, check JavaScript syntax:

```sh
node --check app.js
node --check service-worker.js
```

No license has been selected yet, so this repository currently has no license for reuse or redistribution.
