# Google Calendar sign-in setup

ADOS uses Google's browser-based OAuth token flow. There is no backend, client secret, or stored refresh token. Tasks remain in this browser; the short-lived Google access token is kept in memory and is discarded when the app closes or the token expires.

## Configure the app

1. In Google Cloud Console, create or select a project and enable the **Google Calendar API**.
2. Configure the OAuth consent screen, set the app name to **ADOS**, and add the accounts that can test the app.
3. Create an OAuth client ID for a **Web application**.
4. Add each app origin to **Authorized JavaScript origins**. For local testing, use the exact localhost origin and port; for a hosted app, use its HTTPS origin. On GitHub Pages, authorize `https://<username>.github.io` without the repository path. A redirect URI is not used by this popup flow.
5. Copy the client ID into `google-calendar-config.js`, replacing the empty string. A client ID is public; never put a client secret in this file.
6. Serve ADOS from HTTPS (or localhost), then choose **Planner → Connect Google**.

Google may show an unverified-app warning while the consent screen is in testing. Public distribution may require Google's OAuth verification for the requested Calendar scope.

ADOS requests `openid`, `email`, and `calendar.events.owned` to identify the account and read/write events on its primary calendar. Google events appear read-only in ADOS; dated ADOS tasks are created or updated as Google Calendar events. Task changes made in Google Calendar are not copied back into ADOS. Samsung Calendar can show the same calendar after the same Google account is added in Samsung Calendar settings.

## Using the connection

- Sign in once per browser session; sync runs after connection and after task changes while the token is valid.
- After reopening ADOS or when Google expires the token, press **Reconnect Google** or **Sync now**. The account email is remembered locally, but the access token is not.
- **Disconnect** forgets the local account link. To revoke Google's consent as well, remove ADOS from [Google Account third-party connections](https://myaccount.google.com/permissions).
- Existing `.ics` import/export remains available for other calendar apps.
