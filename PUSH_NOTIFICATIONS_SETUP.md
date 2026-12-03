# Push notification setup

ADOS uses Firebase Authentication to identify the user, Firebase Cloud Messaging (FCM) to register browser or Android devices, and a small Firebase Admin API to associate each device token with its signed-in Firebase user. The app does not store Firebase ID tokens or user IDs in `localStorage`.

The backend registers device tokens, synchronizes reminders for each device, and sends due reminders through FCM. Each reminder is sent to tokens registered by the same Firebase user and device. The included GitHub Actions workflow checks for due reminders every five minutes; scheduled jobs can be delayed by GitHub.

## Firebase Console

1. In project `ados-bc339`, enable **Authentication → Sign-in method → Google**.
2. Add `ados-bc339.web.app` and `ados-fmdx.netlify.app` under **Authentication → Settings → Authorized domains** if both serve the app. Add `ados.com` only after you own and host the app there. For local browser development, add `127.0.0.1`. This is separate from the Google OAuth client's **Authorized JavaScript origins**.
3. Enable **Cloud Messaging** and the **Firebase Installations API** and **FCM Registration API** in the project.
4. In **Project settings → Cloud Messaging → Web configuration → Web push certificates**, copy the complete VAPID **public** key into `vapidKey` in `firebase-options.js`. If a key pair already exists, use its existing public key instead of generating another one. The public key must decode to a 65-byte uncompressed P-256 point (first byte `0x04`); the current value passes this format check. Confirm it is the public key for `ados-bc339`. Never copy or publish the VAPID private key. This key is for web push; Android FCM does not use it.
5. In **Project settings → General**, register an Android app with package name `com.ados.organizer`. Add the debug signing SHA-1 (`3F:6E:D3:C2:96:E3:7E:46:76:B9:4C:65:FB:4F:9F:A8:71:5B:01:9B`) and any release/Play signing SHA-1 values. Enable Google as an Authentication provider, then download the matching `google-services.json`.
6. Put that Android configuration file at `android/app/google-services.json`. It is ignored by Git and must be obtained from the Firebase project; do not substitute a Web config file.

The currently supplied Android file matches the package and Firebase project, but its `oauth_client` list is empty. The Firebase project's Web client ID is explicitly configured as Android's `default_web_client_id` in `android/app/src/main/res/values/strings.xml`. Google sign-in still requires Google to be enabled as a Firebase Authentication provider and the Android package/SHA-1 OAuth client to be registered in the same Google Cloud project. After that setup, download a refreshed config from Firebase.

The Firebase Web config in `firebase-options.js` identifies project number `514393405021`. The supplied Google Calendar OAuth IDs start with project number `1046403182241`, so they belong to a different Google Cloud project and must not be used for Firebase Authentication. The Firebase Web client ID supplied for project `ados-bc339` is used by the native Firebase Authentication plugin; the separate Android OAuth client must also be registered for package `com.ados.organizer` and the signing SHA-1.

The Firebase Web config and VAPID public key in `firebase-options.js` are client-side values, not server credentials. Never put a Firebase service-account private key in the web app.

## Configure and deploy the API

Create/import a Vercel project for this repository and set `ados-backend` as its **Root Directory**. Use the **Other** framework preset, Node.js 22, and the default npm install command; no build or output directory is required. The existing `ados-backend/vercel.json` configures the API functions. The project exposes:

- `GET /api/health`
- `POST /api/register-fcm-token`
- `POST /api/unregister-fcm-token`
- `POST /api/sync-reminders`
- `GET /api/send-due-reminders` (protected by `CRON_SECRET`)

Set these Vercel environment variables:

- `FIREBASE_PROJECT_ID=ados-bc339`
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete service-account JSON, stored as a Vercel secret/environment variable, never committed to Git. Grant the service account only the permissions needed to verify Firebase ID tokens and read/write Firestore documents in `fcm_tokens` and `scheduled_reminders`.
- `ALLOWED_ORIGINS`: comma-separated exact origins, including `https://ados-fmdx.netlify.app` and `https://ados-bc339.web.app` if both serve the app. Add `https://ados.com` only after you own and host the app there. Add local development origins if needed: `http://127.0.0.1:8000,http://localhost:8000,capacitor://localhost`. Do not include paths or trailing slashes.
- `CORS_ORIGIN`: optional single additional exact origin, such as `https://ados-fmdx.netlify.app`. It is added to `ALLOWED_ORIGINS` (or the defaults) if set.
- `CRON_SECRET`: a randomly generated secret of at least 32 characters used only by the reminder scheduler. Add the same value as a GitHub Actions repository secret; do not commit it.

`ados-bc339.web.app` and `ados-fmdx.netlify.app` (and `ados.com` if you own and host it) are app origins, not the backend URL. `apiBaseUrl` in `firebase-options.js` is set to the Vercel API origin only; rebuild and publish the web app after changing it. Do not include `/api` in the base URL.

The repository does not contain Vercel credentials or the Firebase Admin private key. Configure and deploy the project from the Vercel dashboard (or an authenticated Vercel CLI session); do not commit credentials or paste them into chat. Rotate any service-account key that has previously been exposed, then add only the replacement to Vercel's encrypted environment variables.

For local development, set `apiBaseUrl` to `http://127.0.0.1:3000`, set `FIREBASE_PROJECT_ID`, and provide Admin credentials with `FIREBASE_SERVICE_ACCOUNT_PATH` or Application Default Credentials. Start the API with `npm run backend:start`; serve the web app separately at `http://127.0.0.1:8000`.

## Run the scheduler

The repository includes `.github/workflows/send-due-reminders.yml`. In GitHub repository **Settings → Secrets and variables → Actions**, add:

- Variable `ADOS_API_BASE_URL`: the deployed API origin, with no trailing slash.
- Secret `CRON_SECRET`: the same random value configured on Vercel.

Enable GitHub Actions for the repository. The workflow invokes the protected sender every five minutes and can also be started manually. It can be delayed under GitHub load. Vercel Hobby cron jobs run only once per day, so they are not suitable for near-time reminders; Vercel’s current cron limits are documented at <https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing>.

The app sends each device's incomplete tasks with a date and time after that device has signed in and enabled push notifications. Changes, completions, and deletions synchronize the schedule. Reminders use the task's local date/time and are delivered to that device's registered FCM token(s). Each device is limited to 200 scheduled reminders.

## Enable notifications

1. Set the deployed API origin in `firebase-options.js`, rebuild the web assets with `npm run build:web`, and for Android run `npm run android:debug`.
2. In ADOS Planner, choose **Sign in for reminders**. This Firebase sign-in is separate from Google Calendar access.
3. Choose **Enable notifications** and grant the OS/browser permission.
4. Check the `fcm_tokens` and `scheduled_reminders` Firestore collections. Device tokens are keyed by a SHA-256 hash and associated with the verified Firebase Auth UID and device ID. Reminder requests require a Firebase ID token; the API does not accept a client-supplied user ID.

Web push requires a supported browser and a secure context (HTTPS or localhost). Android push requires Google Play services, Android 13+ notification permission, and the Android Firebase config described above. Permission is requested only after the user presses **Enable notifications**.

## Local API smoke checks

With the backend running, `GET http://127.0.0.1:3000/api/health` should return `{"status":"ok"}`. Token registration and reminder synchronization require a signed-in Firebase user and an authorized app origin. Due-reminder delivery requires `CRON_SECRET`; the backend rejects requests without valid authorization.

## Combined integration smoke test

Run `npm run test:integrations` after the API is deployed. Set `ADOS_API_BASE_URL` to the Vercel origin and `ADOS_APP_ORIGIN` to the app's exact HTTPS origin (for example `https://ados-fmdx.netlify.app`). The test checks the Firebase project and VAPID key locally, then checks API health, CORS, and rejection of unauthenticated token registration. It also checks Firebase-authenticated temporary token registration/cleanup and a read-only Google Calendar API call when the corresponding short-lived tokens are provided as `FIREBASE_ID_TOKEN` and `GOOGLE_CALENDAR_ACCESS_TOKEN`.

The script never prints these tokens. Keep them local; do not paste them into chat, commit them, or place them in a shared log. The optional direct FCM delivery test sends a real notification to `FCM_TOKEN` and requires the rotated Admin key at `FIREBASE_SERVICE_ACCOUNT_PATH`; run it only when ready to send that notification:

```sh
npm run test:integrations -- --send-test-push
```

The script reports optional checks as skipped when their credentials are absent. A malformed VAPID key or missing API origin is a failure, not a successful push setup.
