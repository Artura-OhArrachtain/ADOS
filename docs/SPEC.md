# ADOS implementation spec

Status: draft for review · Branch: `review/loops-and-spec` · Companion: [REVIEW.md](./REVIEW.md)

This spec finishes the app the current code already describes. It does not add a new product
direction. Each item says what "done" means and how it is tested, so it can land as its own PR.

## Ground rules

- **Edit sources, never `www/`.** `www/` is build output and is deleted on every build. Notebook edit
  code written into `www/app.js` is lost the next time `npm run build:web` runs.
- **One behaviour per PR**, with a test that fails before the change and passes after it.
- **Server owns validation.** Every new operation gets a validator in `azure-backend/src/*` and a test
  in `azure-backend/test/`.
- **No new required cloud services.** Azure Functions + Cosmos stay the backend.
- **Tests run with** `node --test scripts/*.test.mjs scripts/*.test.cjs azure-backend/test/*.test.js`
  and CI must stay green.

## Status

On branch `review/loops-and-spec`:

- **Phase 0 done:** H1 (size check fails any tracked file over 1 MB; no exclusion needed, the largest
  Android splash is 889 KB), H2 (script tag removed, button hidden until F3), H3, H4, H5 (README note).
  The Android build was not run locally (no JDK or SDK on the review machine); CI runs it.
- **L1 and F2 done**, with backend and client tests. Deploy the backend before the web app: the
  current backend rejects `origin` on answer entries (400) and has no `/assistant/history` route.
  The client degrades: history shows "unavailable" and notes keep working.
- **F1 done.** An entry's version is `updatedAt`, falling back to `createdAt` for older entries (no
  migration). A retried edit whose content already matches is a no-op, not a conflict. Conflicts
  return 409 and deleted entries 404, each with a `reason` the client reads. The route passes
  `reason` through, but `functions.js` has no tests, so that one line is covered only by reading.
  Same deploy order: the current backend rejects `update-entry` (400) and the edit shows that error.
- **L2 (without dead letters) and L3 done.** Retryable errors (network, 429, 5xx, a busy 409, two
  local races) back off 5 s → 60 s from a single `nextAttemptAt` that timers and events cannot
  shorten. Sign-in expiry keeps its sign-out path; task conflicts keep Keep both versions. Every
  other failure pauses automatic sync until Sync now. The server tags out-of-sequence 409s with
  `reason: "out-of-sequence"`; until it is deployed, those 409s are retried with backoff.
  **Not done: poison dead letters.** A task change the server rejects now pauses sync with the
  server's message instead of retrying every minute, but it still blocks later changes. Setting
  it aside means renumbering later journal operations and reverting that change locally, so it
  waits for a decision on what "Keep a local copy" should mean.
- **L6 mostly done** (upstream `af60b52`, fixed forward in `scripts/google-calendar.test.cjs`). The
  first version broke Google Calendar right after sign-in: a leading slash made every events request
  404, and the HTML error page was retried forever. Fixed with it: no `orderBy`/`timeMin`/`timeMax`
  next to a sync token, every page read, a 410 falls back to a full list, the token is dropped on
  connect, disconnect or when the calendar moves past the synced months, incremental changes are
  merged into the full event set instead of replacing it, and the 30-day completed-task check is no
  longer reversed. **Not done:** the sync token lives in memory only (one full list per app start),
  and the PATCH/POST concurrency item.
- **L5 done** (upstream `af60b52`, fixed forward). That version passed the event's time zone to
  `Intl.DateTimeFormat` as a locale, so any timed event Google returned with a zone failed with
  "Invalid language tag", and it sent `dateTime` as "09:00:00 PST" with no date. Events are sent as
  a dated local time again. Matching compares the wall-clock date and time in the event's own zone,
  and an update keeps that zone unless the task's date or time changed. The two fixed repros (time
  zones, sync window) are now regression tests in `scripts/google-calendar.test.cjs`.
- **L7 done.** Device acknowledgements bound conflict receipts; tombstones expire after 90 days once
  active devices have synced since deletion, and devices inactive for 90 days are retired. Devices
  that return after retirement rebase local tasks rather than losing local edits. Completed tasks
  older than 180 days are stored as individual archive records and paged into Already done; legacy
  tasks without `completedAt` use `createdAt`. Archived tasks can be reopened or deleted. Backend
  retention/archive tests and client reset/archive tests cover these paths.

## Phase 0 · Repo hygiene

| ID | Change | Done when |
|----|--------|-----------|
| H1 | Delete `re` and `sys` (two 12 MB PostScript screenshots made by ImageMagick `import` when an agent's `python3 -c "import re ..."` lost its quotes). | Files gone; CI step fails any tracked file over 1 MB outside `android/**/res`. |
| H2 | Resolve `biometric-auth.js`: `index.html` loads it and shows a Biometric button, but the file does not exist and the build does not produce it. | Either F3 ships it, or the tag and button are removed until F3. No 404 in the console. |
| H3 | Delete root `gradle.properties`. Gradle reads `android/gradle.properties`; the root file is never loaded, and `com.android.compiler.enableAapt2` is not a real AGP property. | File gone; `npm run android:debug` still builds. |
| H4 | Version the service-worker cache from the build (content hash) instead of hand-bumping `daylight-shell-v41`. | `build-web.mjs` writes the hash into `www/service-worker.js`; a changed asset always yields a new cache name. |
| H5 | Commit messages describe the change (36 of 40 commits are titled `main`). | Process note in README "Contributing". |

## Phase 1 · Loop and growth fixes

Evidence and repros for each are in [REVIEW.md](./REVIEW.md).

### L1 · Ask Pal stops re-reading its own answers (notebook history feedback loop)

Today `searchExcerpts` searches source items **and every notebook entry**, and saved answers are
stored as `Question: … Answer: …`. A saved answer contains every term of the question, so it beats
the original source and Pal answers from its old answer. `lastQuestion` is also merged into every new
search, so the previous topic wins unrelated questions.

- Add `origin` to notebook entries: `"note" | "pal-answer" | "public-answer"`. Server accepts it on
  `add-entry`; entries without it are treated as `"note"` (old data). Infer `pal-answer` /
  `public-answer` for old entries whose text starts with `Question: ` and whose sources are non-empty.
- Ask Pal searches source items and `origin: "note"` entries only. Answers are never retrieval input.
- Remove `lastQuestion` blending. A follow-up is an explicit "Ask a follow-up" button that reuses the
  previous answer's **source excerpt**, not its text.
- Ranking: drop a small English stopword list, score by distinct-term coverage, break ties toward
  source materials, and require coverage ≥ 50% of non-stopword terms (else "no match").
- **Done when:** the two Ask Pal repros in REVIEW.md invert (source ranks first; new topic wins), and
  `pal-notes.test.mjs` covers both.

### L2 · Task sync stops retrying permanent failures every minute

`connect()`/`synchronize()` errors that are not `RetryableSyncError` are shown once, but the 60-second
interval, `visibilitychange`, `online` and every task edit call `scheduleSync(0)` again, so the same
failure repeats forever (one token request + one `GET /api/tasks` each time, one console error each
time). Examples: reminder registration owned by another account, invalid acknowledgement, 400 from
server validation, 413 storage limit.

- Classify errors into `retryable`, `auth`, `blocked` (needs the user) and `poison` (one operation the
  server rejects).
- Keep a single `nextAttemptAt`. The interval and event triggers may only run a sync when
  `Date.now() >= nextAttemptAt` and the state is not `blocked`.
- `poison`: move the head operation to a `deadLetters` list in the journal and show "Keep a local copy /
  Discard" for it, then continue with the rest of the queue.
- **Done when:** a test drives a permanent `connect()` failure and the interval ticks 10 times with
  exactly one network attempt; a poisoned op no longer blocks later ops.

### L3 · Backoff is not cancelled by the interval

Same root as L2: `scheduleSync(0)` from the interval calls `clearTimeout(syncTimer)`, discarding a
pending backoff timer. Covered by `nextAttemptAt` in L2.

### L4 · Web Push gives up on permanent delivery errors

`sendReminders` marks only 404/410 as expired; any other failure is `retry`, so a subscription that
always fails (400, 401, 403, 413) is retried every minute forever.

- Treat 400/401/403/404/410/413 as permanent → `expired` (remove device, client re-subscribes).
- For 429/5xx/timeouts, count attempts per claim key; back off 1, 2, 4 … 30 minutes; give up after 6.
- **Done when:** `web-push.test.js` covers both paths.

### L5 · Google Calendar timed tasks stop ping-ponging between time zones

`googleEventBody` sends a floating local time plus the device's zone; `googleEventMatchesTask`
compares instants. Two devices in different zones each see the other's write as stale and PATCH it
back, every 5 minutes and on every task change.

- Compare the event's **wall-clock** date and time in `event.start.timeZone` to `task.date`/`task.time`
  (format with `Intl.DateTimeFormat` in that zone), not instants.
- Keep the zone the event already has unless the task's date/time changed locally.
- **Done when:** the time-zone repro returns `true` on both devices and a test pins it.

### L6 · Google sync window stays bounded

`getGoogleSyncWindow` stretches to the month of the oldest dated task, including completed ones, so
each sync lists years of events, and it grows forever.

- Window = visible month ±1 plus the months of **open** tasks and tasks completed in the last 30 days.
- Then switch to incremental sync: store `nextSyncToken` per account and call `events.list` with
  `syncToken` (full re-list only on HTTP 410).
- Replace `events.find` inside the task loop with a `Map`, and run PATCH/POST with a concurrency of 4.
- **Done when:** window test passes for a 2023 completed task; sync makes one list call when nothing
  changed.

### L7 · Server task document stops growing without bound

The task document keeps every live task, every deleted id (`deleted`) and every conflict receipt
forever, inside a 950 KB limit: about 3,700 tasks at ~254 bytes each, or roughly a year at 10 tasks a
day, before sync fails with 413. Every client `GET` and 60-second poll downloads the whole thing.

- Tombstones store `{ id, at }`; prune entries older than 90 days after every active device has
  synchronized since deletion. Devices unseen for 90 days are retired, and returning devices rebase
  local tasks against server state.
- Conflict receipts are pruned through each device's acknowledged sequence.
- Completed tasks older than 180 days move into individual archive records and are loaded in pages
  only after the active "Already done" tasks. For legacy completed tasks without `completedAt`,
  eligibility uses `createdAt`. Users can reopen archived tasks or delete them permanently.
- Archive/state changes use Cosmos transactional batches. **Done when:** `task-sync.test.js` keeps
  the state document bounded across 10,000 create/delete cycles and covers archive paging, restore,
  deletion, acknowledgement, and stale-device reset.

### L8 · Overdue reminders (decision needed)

Rollover keeps the reminder time, so every unfinished timed task re-notifies every day (toast, Web
Push and Android). Options: (a) keep daily nudges, (b) notify once, (c) once, then a daily digest.
Pick one before implementing.

## Phase 2 · Performance

| ID | Change | Done when |
|----|--------|-----------|
| P1 | Pal stops refetching both full stores on every Pal / Pal's Notes / Materials click. Load on sign-in, after mutations (the POST already returns fresh data), and on focus if older than 5 minutes. | Clicking between tabs 10× makes 0 requests. |
| P2 | `GET /assistant` returns item metadata (`id, kind, title, createdAt, bytes`); text loads per item and is cached in IndexedDB (items are immutable). | First paint of Materials downloads < 10 KB for 100 items. |
| P3 | Conditional GETs: task, assistant and notebook endpoints return the Cosmos `_etag` as `ETag` and honour `If-None-Match` with 304. | Idle polling transfers headers only. |
| P4 | Notebook rendering builds entry bodies on `<details>` toggle; a selection change only updates select values and the entries list. | Rendering 100 entries does not create 100 `<pre>` bodies up front. |
| P5 | Task rendering updates the active view only; "Already done" shows the latest 50 with "Show more". | `render()` cost is flat with 5,000 completed tasks. |
| P6 | Ask Pal precomputes a lowercase term index when data loads, not per question. | Search is a lookup, not a re-scan. |
| P7 | `nextBatch` tracks running byte size instead of re-serializing the growing batch (today O(n²), up to 100 stringify calls of up to 120 KB). | Unit test on 100 ops. |
| P8 | Sync polling slows to 5 minutes while the tab is hidden and resumes at 60 s on focus. | Timer test. |

## Phase 3 · Finish the designed features

### F1 · Edit notebook entries

Someone was adding this through `www/app.js` (lost on build). Do it in the sources.

- Server: `update-entry` `{ id, notebookId, title, text, baseUpdatedAt }`. Reject with 409 when
  `baseUpdatedAt` ≠ stored `updatedAt`. Store `updatedAt` on every entry. `sources` are read-only.
- Client: Edit button per entry → fills title/text, Save becomes "Update note", Cancel restores.
  A 409 shows "Changed on another device" with "Reload" and "Save as new note".
- **Done when:** server and client tests cover update, conflict and cancel.

### F2 · Pal history, separate from notebooks

Give Q&A results their own place so notebooks stay curated and Pal does not learn from itself (L1).

- Server: `assistant/history` list, newest first, capped at 50 (oldest dropped), counted inside the
  900 KB limit. Each record: `{ id, kind: "private" | "public", question, answer, sources, createdAt }`.
- Client: a "History" section in Pal listing recent questions with "Save to notebook" and "Delete",
  plus "Clear history". Ask Pal and public search append to it automatically.
- History is never searched by Ask Pal.
- **Done when:** history round-trips, the cap holds, and Save to notebook creates an
  `origin: "pal-answer"` / `"public-answer"` entry.

### F3 · Biometric unlock on Android

The plugin is installed and configured and the button exists, but nothing calls it. Its purpose is to
remove "Android requires signing in again after reopening the app".

- Request `offline_access` in the native sign-in so Entra returns a refresh token.
- Store the refresh token encrypted with an Android Keystore key that requires biometric
  authentication (needs a secure-storage plugin; the biometric plugin alone stores nothing).
- On launch: "Unlock with biometrics" → decrypt → refresh → `connect()`. Sign out deletes the key.
- **Done when:** reopen + biometric restores sync on a test device; sign-out leaves nothing usable.
  Security review required before merge.

### F4 · Edit tasks (decision needed)

The app can add, check off and delete tasks, but not change a title, date, time or category. The
sync protocol already supports `update` operations. Confirm this is in scope.

### F5 · Verify browser push delivery

README marks it unverified. Write a manual test plan (Chrome desktop, Chrome Android, Firefox) and a
staging switch that schedules a reminder one minute out.

## Order of work

1. Phase 0 (one PR).
2. L1 + F2 together (they share the data model), then F1.
3. L2/L3, L4, L5, L6, L7 (independent PRs).
4. Phase 2 items, measured before and after.
5. F3, F4 and F5 after the decisions below.

## Open decisions

1. L8 overdue reminder behaviour.
2. F4 task editing in scope?

Decided: "the history section of the notebook" means the answers that Ask Pal and public search
save to notebooks (covered by L1 and F2), and this work goes to `Artura-OhArrachtain/ADOS` as pull
requests.
