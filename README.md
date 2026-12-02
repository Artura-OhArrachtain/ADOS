# ADOS

ADOS is a free, ADHD-friendly task organizer and planner. It is a static, local-first web app that can be installed as a progressive web app (PWA).

## Features

- Capture tasks with dates, reminder times, and categories.
- Organize work in Today, Planner, and All Tasks views.
- Choose from four light themes.
- Get in-app reminders while ADOS is open.
- Install the app on supported desktop and mobile browsers; the app shell is cached for offline use.
- Import and export calendar events with `.ics` files.
- Optionally connect Google Calendar: dated ADOS tasks sync to the primary calendar, while Google-only events are shown read-only.

## Run locally

You need Python 3 to serve the static files locally:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open <http://127.0.0.1:8000>. A local web server is required for PWA service-worker features; opening `index.html` directly as a file will not enable them.

For production hosting, serve the files over HTTPS. ADOS has no build step or package installation.

## Google Calendar

Google sign-in is optional and disabled until you configure an OAuth client ID. Follow [Google Calendar sign-in setup](./GOOGLE_CALENDAR_SETUP.md).

`google-calendar-config.js` contains only the public OAuth client ID. Never put a client secret or other private credential in this static app. For GitHub Pages, authorize the site's origin (for example, `https://<username>.github.io`) in Google Cloud; do not include the repository path.

## Privacy and data

Tasks and theme preferences are stored in the browser's local storage and are not backed up or shared between devices automatically. In-app reminders only appear while the app is open. If Google Calendar is connected, dated tasks are sent to the connected Google account; the short-lived access token stays in memory and is not saved.

## Contributing

ADOS is plain HTML, CSS, and JavaScript. No build or test runner is configured. Before submitting changes, check JavaScript syntax:

```sh
node --check app.js
node --check service-worker.js
```

No license has been selected yet, so this repository currently has no license for reuse or redistribution.
