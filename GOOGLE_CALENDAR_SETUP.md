# Google Calendar sign-in setup

ADOS uses Google's OAuth token flow. The PWA uses Google Identity Services in the browser; the Android app uses native Google sign-in. There is no backend, client secret, or stored refresh token. Tasks remain on this device; the short-lived Google access token is kept in memory and is discarded when the app closes or the token expires.

## Configure the app

1. In Google Cloud Console, create or select a project and enable the **Google Calendar API**.
2. Configure the OAuth consent screen, set the app name to **ADOS**, and add the accounts that can test the app.
3. Create an OAuth client ID for a **Web application**.
4. Add each browser app origin to **Authorized JavaScript origins**. For local testing, use the exact localhost origin and port; for a hosted app, use its HTTPS origin. On GitHub Pages, authorize `https://<username>.github.io` without the repository path. A redirect URI is not used by the browser token flow.
5. Set the Web client ID as both `window.DAYLIGHT_GOOGLE_CLIENT_ID` and `window.DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID` in `google-calendar-config.js` (they may also be different Web client IDs). Both values must be **Web application** client IDs and are public; never put a client secret in this file. The Android app uses the Android-specific Web ID when present.
6. For Android, create a second OAuth client ID for an **Android** application in the same Google Cloud project:
   - Package name: `com.ados.organizer`.
   - SHA-1 certificate fingerprint: use the signing certificate for the APK. For a local debug build, get it with `keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android -keypass android` after the first Android build creates that file. For a release APK, register the release signing certificate too. Never commit a keystore or its passwords.
   - Do not put the Android client ID in JavaScript. The Android client is registered in Google Cloud to verify the app identity; the native plugin uses the Web client ID.
7. For the PWA, serve ADOS from HTTPS (or localhost). For Android, build and install the debug APK as described in the README. Then choose **Planner → Connect Google**.

Google may show an unverified-app warning while the consent screen is in testing. Public distribution may require Google's OAuth verification for the requested Calendar scope.

ADOS requests `openid`, `email`, and `calendar.events.owned` to identify the account and read/write events on its primary calendar. Google events appear read-only in ADOS; dated ADOS tasks are created or updated as Google Calendar events. Task changes made in Google Calendar are not copied back into ADOS. Samsung Calendar can show the same calendar after the same Google account is added in Samsung Calendar settings.

## Using the connection

- Sign in once per app session; sync runs after connection and after task changes while the token is valid.
- After reopening ADOS or when Google expires the token, press **Reconnect Google** or **Sync now**. The account email is remembered locally, but the access token is not.
- **Disconnect** forgets the local account link. To revoke Google's consent as well, remove ADOS from [Google Account third-party connections](https://myaccount.google.com/permissions).
- Existing `.ics` import/export remains available for other calendar apps.
