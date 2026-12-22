# Google Calendar sign-in setup

ADOS uses Google's OAuth token flow. The PWA uses Google Identity Services in the browser; the Android app uses native Google sign-in. Calendar access uses no backend, client secret, or stored refresh token. The short-lived Google access token is kept in memory and is discarded when the app closes or the token expires.

## Google sign-in for task sync

Task sync uses Google sign-in only. The browser sends the Google ID token to the Azure API, which verifies its signature, expiry, issuer, and audience before using the Google subject as the account ID. The ID token stays in memory and is sent only to ADOS API requests until it expires; sign in again after reopening the app or when prompted. Data from a previous email-code account remains separate. Before switching, export it from an older ADOS version and import it after signing in with Google; the accounts are not automatically merged.

The web OAuth client ID in `google-calendar-config.js` is shared with this sign-in flow. The Azure Function App must have `GOOGLE_CLIENT_ID` set to that same Web application client ID; `infra/backend.bicep` supplies the currently configured ID by default. The backend deployment workflow also sets it from `google-calendar-config.js`. If you change OAuth clients, update the frontend configuration and deploy the frontend and backend. Authorize the app's origins in Google Cloud as described below.

## Configure the app

1. In Google Cloud Console, select the same project as the Calendar Web OAuth client: project number `514393405021` (`ados-bc339`). Enable the **Google Calendar API** in this project.
2. Configure the OAuth consent screen in this project, set the app name to **ADOS**, add `https://www.googleapis.com/auth/calendar.events.owned` under **Data Access**, and add the Google accounts that will test the app if the app is in Testing status.
3. Create an OAuth client ID for a **Web application**.
4. Add each browser app origin to **Authorized JavaScript origins** on the Web client, including `https://kind-pond-0d7c21c1e.6.azurestaticapps.net` for the Azure app. Add legacy origins only if still used, and add `https://ados.com` only if you own and host it. For local testing, enter the exact scheme, host, and port without a trailing slash. For example, if ADOS is open at `http://127.0.0.1:8000/`, add `http://127.0.0.1:8000`; `127.0.0.1` and `localhost` are different origins. On GitHub Pages, authorize `https://<username>.github.io` without the repository path. A redirect URI is not used by the browser token flow.
5. Set a **Web application** client ID as `window.DAYLIGHT_GOOGLE_CLIENT_ID` in `google-calendar-config.js`. Set `window.DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID` to a Web application client ID from the same Cloud project; it can reuse the same Web client ID. The native Android plugin requires a Web client ID here, not the Android-type client ID created in the next step. The current Calendar Web client ID belongs to Google Cloud project `514393405021` (project `ados-bc339`). Client IDs are public; never put a client secret in this file.
6. For Android, create a second OAuth client ID for an **Android** application in the same Google Cloud project:
   - Package name: `com.ados.organizer`.
   - SHA-1 certificate fingerprint: use the signing certificate for the APK. For a local debug build, get it with `keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android -keypass android` after the first Android build creates that file. For a release APK, register the release signing certificate too. Never commit a keystore or its passwords.
   - Do not put the Android client ID in JavaScript. The Android client is registered in Google Cloud to verify the app identity; the native plugin uses the Web client ID.
7. For the PWA, serve ADOS from HTTPS (or localhost). For Android, build and install the debug APK as described in the README. Sign in with Google under **Settings → Google account**. To enable Calendar sync, select **Connect Google Calendar** in that same section and grant Calendar access.

Google may show an unverified-app warning while the consent screen is in testing. Public distribution may require Google's OAuth verification for the requested Calendar scope.

If Android sign-in fails with `Auth.Api.Credentials: [16] Account reauth failed` (reported by the plugin as `SIGN_IN_CANCELED`), create or correct an **Android** OAuth client in the same Cloud project (`514393405021`) as the configured Web client. It must match package `com.ados.organizer` and the SHA-1 of the certificate that signed the installed APK. Check the APK with `apksigner verify --print-certs android/app/build/outputs/apk/debug/app-debug.apk`; GitHub Actions debug builds can have a different fingerprint on each runner. Play-distributed builds need the Play app-signing SHA-1. The Android client ID itself is not passed to the plugin or added to JavaScript.

If Android sign-in fails with error **28444** (“Developer console is not set up correctly”) after the ID-token credential succeeds, the additional Calendar-scope authorization may be failing. Verify that the Google Calendar API is enabled and `https://www.googleapis.com/auth/calendar.events.owned` is configured for the consent screen in project `514393405021`. Also verify the configured Calendar client ID is a **Web application** client ID and is in the same Cloud project as the Android OAuth client.

ADOS requests `openid`, `email`, and `calendar.events.owned` to identify the account and read/write events on its primary calendar. Google events appear read-only in ADOS; dated ADOS tasks are created or updated as Google Calendar events. Task changes made in Google Calendar are not copied back into ADOS. Samsung Calendar can show the same calendar after the same Google account is added in Samsung Calendar settings.

## Using the connection

- Sign in once per app session; sync runs after connection, after task changes, when the app returns online or becomes visible, and periodically while the token is valid. Temporary failures retry with backoff.
- ADOS saves dated task changes on this device immediately and keeps a local snapshot of read-only Google events. If the connection is interrupted, the saved calendar view remains available and pending task changes are sent after reconnection.
- After reopening ADOS or when Google expires the token, press **Reconnect Google** or **Sync now**. The account email and calendar view are remembered locally, but the access token is not.
- **Disconnect** forgets the local account link and removes the saved Google event view. To revoke Google's consent as well, remove ADOS from [Google Account third-party connections](https://myaccount.google.com/permissions).
- Existing `.ics` import/export remains available for other calendar apps.
