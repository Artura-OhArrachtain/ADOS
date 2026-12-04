# ADOS

ADOS is a free, ADHD-friendly task organizer and planner. It is a local-first web app that can be installed as a progressive web app (PWA) or packaged as an Android app.

## Features

- Capture tasks with dates, reminder times, and categories.
- Organize work in Today, Planner, and All Tasks views.
- Unfinished dated tasks move to the current day when their day has passed; completed and undated tasks stay put. Reminder times are retained.
- Choose from four light themes.
- Get in-app reminders while ADOS is open.
- Install the app on supported desktop and mobile browsers; the app shell is cached for offline use.
- Install the Android APK directly; tasks and preferences remain on the device.
- Import and export calendar events with `.ics` files.
- **Optionally connect Google Calendar**: dated ADOS tasks sync to the primary calendar, while Google-only events are shown read-only.
- Optional Firebase sign-in and push reminders for browser/PWA and Android; device task schedules are synchronized to a secured backend and checked every five minutes by GitHub Actions.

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

### Firebase Hosting

Firebase Hosting publishes the generated `www/` app build to project `ados-bc339`. After installing/authenticating with Firebase CLI, run:

```sh
npm run firebase:deploy
```

The `ados-bc339.web.app` site currently needs this deployment; `ados.com` is parked for sale and should not be used unless you own it.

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

Firebase Authentication's separate Google sign-in (used for push reminders) also requires the signing SHA-1 to be registered on the Android app in Firebase project settings. Refresh the ignored `android/app/google-services.json` after adding it:

```sh
npx -y firebase-tools@latest apps:sdkconfig ANDROID 1:514393405021:android:6add37431b6530c4a67fb4 --project ados-bc339 > android/app/google-services.json
```

The generated file must contain both the matching Android OAuth client and a Web OAuth client. The Calendar client IDs in `google-calendar-config.js` do not replace this Firebase configuration.

In the app, go to **Planner → Connect Google** to sign in. See [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md) for details.

### Push notifications

ADOS can register web/PWA and Android devices for Firebase Cloud Messaging after the user signs in and grants notification permission. Incomplete task reminders are synchronized to the backend and sent at their due time (scheduler checks every five minutes). Set up Firebase, the Vercel API, GitHub Actions secrets, and the Android app configuration using [Push notification setup](./PUSH_NOTIFICATIONS_SETUP.md). Push tokens are stored against a verified Firebase user; service-account credentials remain server-side.

After deployment, run `npm run test:integrations` for API, Firebase Auth, Calendar, and optional FCM delivery smoke checks. See the push setup guide for required local environment variables and the opt-in test notification.

## Google Calendar

Google sign-in is optional and disabled until you configure an OAuth client ID. Follow [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md).

`google-calendar-config.js` contains public OAuth client IDs only. Never put a client secret or other private credential in this static app. For GitHub Pages, authorize the site's origin (for example, `https://<username>.github.io`) in Google Cloud; do not include the repository path.

## Privacy and data

Tasks and theme preferences are stored in the browser's local storage and are not backed up or shared between devices automatically. If push notifications are enabled, incomplete task titles and due times are sent to Firebase for scheduled delivery to that device. In-app reminders also appear while ADOS is open. If Google Calendar is connected, dated tasks are sent to the connected Google account; the short-lived access token stays in memory and is not saved.

Rollover happens on the device while ADOS is open or when it is reopened, using the device's local date. Google Calendar and push reminder schedules update when the app can sync; they do not roll over independently while the app is closed.

## Contributing

The web app is plain HTML, CSS, and JavaScript. Before submitting changes, check JavaScript syntax:

```sh
node --check app.js
node --check service-worker.js
```

No license has been selected yet, so this repository currently has no license for reuse or redistribution.
