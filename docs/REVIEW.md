# ADOS code review: loops and optimization

Reviewed: `main` at `86c9aca` (2026-12-15) · Baseline: 85/85 tests pass · Spec: [SPEC.md](./SPEC.md)

Repros run the real source files in a `vm` and change nothing:

```sh
ADOS_DIR="$PWD" node --test docs/repros/loops.test.cjs
```

They assert today's behaviour, so each fix PR should flip its repro into a real test under `scripts/`
or `azure-backend/test/`. They live in `docs/` so CI does not run them.

**Fixed on `review/loops-and-spec`:** #1 and #2 (their repros moved into `scripts/pal-notes.test.mjs`
as regression tests), #3 except head-of-journal blocking, #14, and the repo hygiene items except
commit history. See SPEC § Status.

**Evidence key:** ✅ reproduced by a test · 📖 from reading the code (line numbers given).

## The notebook history loop (most likely what "history section" means)

There is no section literally named History in Pal's Notes. The notebook's history is the trail of
Ask Pal and public-search answers saved with **Save to notebook**, and that trail feeds back into Pal.

### 1. Pal answers from its own saved answers ✅

`assistant.js:327-342` searches source items **and every notebook entry**. A saved answer is stored as
`Question: <question>\n\nAnswer: <answer>` (`assistant.js:481-484`), so it contains every word of the
question. Ask the same thing again and the old answer outranks the source it came from:

```
ranked: [ '4 Answers: When is the dentist appointment?', '3 Health notes' ]
```

Pal then extracts its answer from its previous answer. Correct the source note and Pal keeps
returning the stale answer, because the copy still wins. Each save adds another copy.

### 2. The previous question hijacks the next one ✅

`assistant.js:328` builds search terms from `${lastQuestion} ${question}`, and there is no stopword
list, so `the`, `when` and `what` count as matches. After asking about the dentist, asking
"What groceries do I need?" returns the dentist note first:

```
ranked: [ '3 Health notes', '2 Groceries' ]
```

`lastQuestion` only changes after a successful answer (`assistant.js:485`), so a failed question
leaves the old topic stuck in every search until one succeeds.

**Fix:** SPEC L1 (answers are never retrieval input; drop `lastQuestion`; stopwords; coverage
threshold) and F2 (a separate, capped Pal History that is not searched).

## Other loops

### 3. Task sync retries permanent failures every minute, forever 📖

`azure-sync.js:367` runs `scheduleSync(0)` every 60 s, and `online`, `visibilitychange` and every task
edit do the same (`:362-366`). When signed out with a cached account, each tick calls `connect()`
again. `syncFailed` (`:181`) only schedules backoff for `RetryableSyncError`, but nothing stops the
interval from re-running a failure that can never succeed: a reminder registration owned by another
account, a 413 storage limit, a 400 on one bad operation. Result: one token request, one full
`GET /api/tasks` and one console error per minute for as long as the app is open. A rejected
operation at the head of the journal also blocks every operation behind it.

`scheduleSync(0)` also calls `clearTimeout(syncTimer)` (`:201`), which discards a pending backoff.

I wrote a repro for this, but the stubbed build of `azure-sync.js` did not run in this session, so
this one stays 📖. **Fix:** SPEC L2/L3. **Update:** the existing `azure-sync.test.mjs` harness reproduces
it without a build; four tests there fail on the old code and pass with the L2/L3 fix. The
head-of-journal blocking is still open (SPEC § Status).

### 4. Google Calendar fights itself across time zones ✅

`googleEventBody` (`app.js:918`) sends a floating local time plus the device's zone;
`googleEventMatchesTask` (`app.js:948`) compares instants. Two devices on the same Google account in
different zones each see the other's write as wrong and PATCH it back, every 5 minutes
(`app.js:1576`) and on every task change:

```
laSends: { dateTime: '2026-12-16T09:00:00', timeZone: 'America/Los_Angeles' }
nySends: { dateTime: '2026-12-16T09:00:00', timeZone: 'America/New_York' }
matchesOnNY: false, matchesOnLA: false
```

Travel is enough to trigger it with one phone and one laptop. **Fix:** SPEC L5. **Update:** fixed;
the repro is now a regression test in `scripts/google-calendar.test.cjs`.

### 5. Web Push retries a broken subscription every minute, forever 📖

`azure-backend/src/functions.js:259-260` treats only 404/410 as expired. Any other failure (for
example 400, 401 or 403 from the push service) settles as `retry`, and the timer runs every minute.
**Fix:** SPEC L4.

### 6. Overdue timed tasks re-notify every day 📖

Rollover moves the date and keeps the time, and clears the "already reminded" flag
(`app.js:248-254`). The new date makes a new Web Push key (`id|dueAt`) and a new Android alarm, so
every unfinished timed task nags again each day. That may be intended; it needs a decision (SPEC L8).

## Growth over time (history that never shrinks)

### 7. The server task document fills up and sync stops ✅ / 📖

Completed tasks are never removed, deleted ids are kept forever as tombstones
(`task-state.js:106`), and conflict receipts are never pruned (`task-state.js:120`). All of it lives
in one Cosmos document capped at 950 KB (`task-store.js:33`):

- About **254 bytes per task** with Google fields → about **3,700 tasks** total. At 10 tasks a day
  that is roughly **one year** before sync fails permanently with HTTP 413. 📖 (measured size)
- 2,000 create/delete cycles leave 2,000 tombstones (47 KB) and zero live tasks; the cap alone is hit
  after about 40,000 deletes. ✅

The 60-second poll also downloads the whole document every time. **Fix:** SPEC L7 + P3.

### 8. Google sync lists your whole calendar history ✅

`getGoogleSyncWindow` (`app.js:881`) widens to the month of the oldest dated task, including
completed ones. One task finished in February 2023 makes every 5-minute sync list four years of
events:

```
{ timeMin: '2023-02-01T05:00:00.000Z', timeMax: '2027-02-01T05:00:00.000Z' }
```

It also looks up events with `events.find` inside the task loop (`app.js:1026`, O(tasks × events))
and sends every PATCH/POST one at a time. **Fix:** SPEC L6. **Update:** the window is fixed and
tested in `scripts/google-calendar.test.cjs`; the lookup and one-at-a-time writes remain.

## Optimization findings

| # | Where | Issue | Spec |
|---|-------|-------|------|
| 9 | `assistant.js:678-679, 688` | Every click on Pal, Pal's Notes or Materials refetches both stores. Each GET reads the full Cosmos document (up to 900 KB of material text) server-side. | P1, P2 |
| 10 | `assistant.js:175-245` | `renderNotebooks` rebuilds all four selects and every entry body (full text in `<pre>`) on any selection change. | P4 |
| 11 | `app.js:523-546` | `render()` rebuilds every view, the calendar and Insights on each change; "Already done" grows without limit. | P5 |
| 12 | `assistant.js:333-339` | Search re-lowercases every 1,100-char window and spreads the term set per window for each question. | P6 |
| 13 | `azure-sync.js:90-101` | `nextBatch` re-serializes the growing batch per operation (O(n²), up to 100 × 120 KB). | P7 |
| 14 | `service-worker.js:1` | Cache name is bumped by hand (`daylight-shell-v41`). A missed bump serves stale JS from cache-first. | H4 |

## Repo hygiene

- **`re` and `sys` are 12 MB screenshots, not code.** Rendered, both show a Cline session on another
  machine. The agent ran `python3 -c "import re ..."` with broken quoting, so the shell ran
  ImageMagick's `import` command, which screenshots the display into a file named after its argument.
  `sys` arrived in the latest commit. 24 MB of the repo is these two files.
- **`biometric-auth.js` is missing.** `index.html:24` loads it and `:292` adds a Biometric button,
  but no source file exists and `build-web.mjs` does not produce it (404, button always disabled).
- **Notebook edit mode was written into `www/app.js`.** The same screenshot shows the agent appending
  `isEditing` / `editingNoteIndex` code to `/mnt/storage/ADOS/www/app.js`. `www/` is build output and
  gitignored, so that work disappears on the next build and was never committed.
- **Root `gradle.properties` does nothing.** Gradle reads `android/gradle.properties`, and
  `com.android.compiler.enableAapt2` is not an Android Gradle Plugin property.
- **Commit messages.** 36 of the repo's 40 commits are titled `main`.

## Not issues

- `recoverConflicts`' `while (true)` (`sync-journal.mjs`) always ends: each pass adds a new conflict
  id or throws.
- Two devices rolling the same task over on the same day do not conflict: the server ignores a
  concurrent change to the same value (`task-state.js` `hasConcurrentChange`).
- Programmatic `select.value` changes in `renderNotebooks` do not fire `change`, so notebook
  selection does not loop.
