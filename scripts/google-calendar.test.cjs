"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const vm = require("node:vm");
const { buildSync } = require("esbuild");

const backupSource = buildSync({
  entryPoints: [join(__dirname, "..", "src", "backup.ts")],
  bundle: true, platform: "browser", format: "iife", globalName: "ADOSBackup", write: false
}).outputFiles[0].text;
const appSource = [backupSource, ...["task-merge.js", "calendar-ics.js", "analytics.js", "app.js"]
  .map((file) => readFileSync(join(__dirname, "..", file), "utf8"))
].join("\n");

const EVENTS_PATH = "/calendar/v3/calendars/primary/events";
// Google rejects these together with a sync token.
const NOT_WITH_SYNC_TOKEN = ["orderBy", "timeMin", "timeMax", "q", "updatedMin", "iCalUID"];

function event(id, start) {
  return { id, status: "confirmed", summary: id, start: { dateTime: start }, end: { dateTime: start } };
}

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function html(status) {
  return { ok: false, status, json: async () => { throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"); } };
}

// `google(request)` answers Calendar API requests; `strictPath` serves only the real path, like Google.
function createApp({ tasks = [], google, strictPath = false, accounts = {} } = {}) {
  const now = new Date("2026-12-04T10:00:00").getTime();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  class Element {
    constructor() {
      this.listeners = {};
      this.classList = { toggle() {}, add() {}, remove() {} };
      this.style = { setProperty() {} };
      this.dataset = {};
      this.value = "";
      this.innerHTML = "";
    }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    append() {}
    click() {}
    focus() {}
    reset() {}
  }
  const elements = new Map();
  const document = {
    hidden: false,
    body: new Element(),
    listeners: {},
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new Element());
      return elements.get(selector);
    },
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
    createElement() { return new Element(); }
  };
  const storage = new Map([["daylight.tasks.v1", JSON.stringify(tasks)]]);
  const requests = [];
  const accessTokens = Object.keys(accounts);
  const window = {
    listeners: {},
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
    dispatchEvent(event) { for (const handler of this.listeners[event.type] || []) handler(event); },
    matchMedia() { return { matches: false }; },
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() {},
    DAYLIGHT_GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
    google: { accounts: { oauth2: {
      hasGrantedAllScopes: () => true,
      initTokenClient: ({ callback }) => ({
        requestAccessToken: () => callback({ access_token: accessTokens.shift(), expires_in: 3600 })
      })
    } } }
  };
  async function fetch(url, options = {}) {
    const parsed = new URL(url);
    const token = options.headers?.Authorization?.replace("Bearer ", "");
    if (parsed.hostname === "openidconnect.googleapis.com") return json(200, { email: accounts[token] });
    const path = strictPath ? parsed.pathname : parsed.pathname.replace("//", "/");
    const request = { path, method: options.method || "GET", params: Object.fromEntries(parsed.searchParams), token,
      body: options.body ? JSON.parse(options.body) : undefined };
    requests.push(request);
    if (!request.path.startsWith(EVENTS_PATH)) return html(404);
    if (request.params.syncToken && NOT_WITH_SYNC_TOKEN.some((key) => key in request.params)) {
      return json(400, { error: { message: "Sync token cannot be used with other request restrictions." } });
    }
    return google(request);
  }
  const context = vm.createContext({
    window, document, navigator: {}, console, Date: Clock, Event, URL, URLSearchParams, structuredClone, fetch,
    crypto: { randomUUID },
    HTMLElement: Element, HTMLInputElement: Element, HTMLButtonElement: Element,
    localStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key)
    }
  });
  vm.runInContext(appSource, context);
  const run = (code) => vm.runInContext(code, context);
  return {
    run,
    requests,
    elements,
    signIn(email = "a@example.com") {
      run(`googleAccessToken = "token"; googleTokenExpiresAt = Date.now() + 3600000; googleAccountEmail = ${JSON.stringify(email)};`);
    },
    async list() { return [...await run("listGoogleEvents()")].map((item) => item.id); }
  };
}

test("events are listed from the Calendar API path Google serves", async () => {
  const app = createApp({ strictPath: true, google: () => json(200, { items: [event("a", "2026-12-05T10:00:00Z")] }) });
  app.signIn();
  assert.deepEqual(await app.list(), ["a"]);
  assert.equal(app.requests[0].path, EVENTS_PATH);
});

test("an incremental sync sends only the sync token and keeps events that did not change", async () => {
  const app = createApp({ google: ({ params }) => params.syncToken === "s1"
    ? json(200, { items: [{ id: "a", status: "cancelled" }, event("c", "2026-12-05T08:00:00Z")], nextSyncToken: "s2" })
    : json(200, { items: [event("a", "2026-12-05T10:00:00Z"), event("b", "2026-12-05T09:00:00Z")], nextSyncToken: "s1" }) });
  app.signIn();
  assert.deepEqual(await app.list(), ["b", "a"], "a full list is sorted by start time");
  assert.deepEqual(await app.list(), ["c", "b"], "the cancelled event is removed and the unchanged one kept");
  const incremental = app.requests[1].params;
  assert.equal(incremental.syncToken, "s1");
  assert.deepEqual(NOT_WITH_SYNC_TOKEN.filter((key) => key in incremental), []);
});

test("every page is read before the sync token is kept", async () => {
  const app = createApp({ google: ({ params }) => {
    if (params.syncToken) return json(200, { items: [], nextSyncToken: "s2" });
    return params.pageToken === "p2"
      ? json(200, { items: [event("b", "2026-12-06T09:00:00Z")], nextSyncToken: "s1" })
      : json(200, { items: [event("a", "2026-12-05T09:00:00Z")], nextPageToken: "p2" });
  } });
  app.signIn();
  assert.deepEqual(await app.list(), ["a", "b"]);
  assert.deepEqual(await app.list(), ["a", "b"]);
  assert.equal(app.requests[2].params.syncToken, "s1");
});

test("an expired sync token falls back to a full list", async () => {
  let expired = false;
  const app = createApp({ google: ({ params }) => {
    if (params.syncToken) return json(410, { error: { message: "Sync token is no longer valid, a full sync is required." } });
    return expired
      ? json(200, { items: [event("d", "2026-12-07T09:00:00Z")], nextSyncToken: "s9" })
      : json(200, { items: [event("a", "2026-12-05T09:00:00Z")], nextSyncToken: "s1" });
  } });
  app.signIn();
  await app.list();
  expired = true;
  assert.deepEqual(await app.list(), ["d"]);
  const last = app.requests.at(-1).params;
  assert.equal(last.syncToken, undefined);
  assert.ok(last.timeMin && last.timeMax);
});

test("moving the calendar past the synced months lists the new months in full", async () => {
  const app = createApp({ google: () => json(200, { items: [], nextSyncToken: "s1" }) });
  app.signIn();
  await app.list();
  app.run("visibleMonth = new Date(2027, 5, 1)");
  await app.list();
  const last = app.requests.at(-1).params;
  assert.equal(last.syncToken, undefined);
  assert.equal(last.timeMin, app.run("new Date(2027, 4, 1).toISOString()"));
});

test("reconnecting with another Google account does not reuse the previous account's sync token", async () => {
  const app = createApp({
    accounts: { "token-1": "a@example.com", "token-2": "b@example.com" },
    google: ({ token, params }) => json(200, { items: [], nextSyncToken: params.syncToken || `sync-${token}` })
  });
  await app.run("connectGoogle()");
  await app.run("connectGoogle()");
  const second = app.requests.filter((request) => request.token === "token-2");
  assert.ok(second.length);
  assert.equal(second[0].params.syncToken, undefined);
  for (const handler of app.elements.get("#google-disconnect").listeners.click) await handler();
  assert.equal(app.run("nextSyncToken"), null, "disconnecting forgets the sync token");
});

test("a non-JSON error page is reported with its HTTP status", async () => {
  const app = createApp({ strictPath: true, google: () => json(200, {}) });
  app.signIn();
  const error = await app.run('googleApiRequest("calendars/nope").catch((error) => error)');
  assert.equal(error.status, 404, "a status means the sync is not retried as if it were a network failure");
});

test("the sync window includes months of recent completed tasks but not old ones", () => {
  const base = { time: "", category: "Personal", createdAt: 1 };
  const app = createApp({ tasks: [
    { ...base, id: "old-done", title: "Old", date: "2026-06-10", completed: true },
    { ...base, id: "soon-done", title: "Soon", date: "2027-04-10", completed: true }
  ], google: () => json(200, {}) });
  const window = app.run("getGoogleSyncWindow()");
  assert.equal(window.timeMin, app.run("new Date(2026, 10, 1).toISOString()"), "June is not pulled in");
  assert.equal(window.timeMax, app.run("new Date(2027, 4, 1).toISOString()"), "April is kept");
});

test("Google-only events stay visible after an incremental sync changes one of them", async () => {
  const app = createApp({ google: ({ params }) => params.syncToken
    ? json(200, { items: [{ ...event("y", "2026-12-06T09:00:00Z"), summary: "y moved" }], nextSyncToken: "s2" })
    : json(200, { items: [event("x", "2026-12-05T09:00:00Z"), event("y", "2026-12-06T09:00:00Z")], nextSyncToken: "s1" }) });
  app.signIn();
  await app.run("syncGoogleCalendar({ quiet: true })");
  await app.run("syncGoogleCalendar({ quiet: true })");
  assert.deepEqual([...app.run("googleEvents.map((item) => item.summary)")], ["x", "y moved"]);
  assert.match(app.elements.get("#google-connection-status").textContent || "", /^Synced a@example\.com/);
});

async function inTimeZone(timeZone, callback) {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

const timedTask = { id: "t1", title: "Call pharmacy", date: "2026-12-16", time: "09:00", category: "Health",
  completed: false, createdAt: 1 };

// What Google returns for an event written as `body`: the same wall-clock time with the zone's offset.
function storedEvent(body, offset) {
  return { ...body, id: "g1", status: "confirmed",
    start: { dateTime: `${body.start.dateTime}${offset}`, timeZone: body.start.timeZone },
    end: { dateTime: `${body.end.dateTime}${offset}`, timeZone: body.end.timeZone } };
}

test("a timed task is sent to Google as a dated local time in the device's zone", async () => {
  const app = createApp({ google: () => json(200, {}) });
  const body = await inTimeZone("America/New_York", () => app.run(`googleEventBody(${JSON.stringify(timedTask)})`));
  assert.deepEqual({ ...body.start }, { dateTime: "2026-12-16T09:00:00", timeZone: "America/New_York" });
  assert.deepEqual({ ...body.end }, { dateTime: "2026-12-16T09:30:00", timeZone: "America/New_York" });
});

test("an event Google returns with a time zone is compared without an error", async () => {
  const app = createApp({ google: () => json(200, {}) });
  await inTimeZone("America/New_York", () => {
    const event = storedEvent(app.run(`googleEventBody(${JSON.stringify(timedTask)})`), "-05:00");
    assert.equal(app.run(`googleEventMatchesTask(${JSON.stringify(event)}, ${JSON.stringify(timedTask)})`), true);
  });
});

test("devices in two time zones accept each other's event instead of rewriting it", async () => {
  const app = createApp({ google: () => json(200, {}) });
  const matches = (event) => app.run(`googleEventMatchesTask(${JSON.stringify(event)}, ${JSON.stringify(timedTask)})`);
  const fromLA = await inTimeZone("America/Los_Angeles", () =>
    storedEvent(app.run(`googleEventBody(${JSON.stringify(timedTask)})`), "-08:00"));
  const fromNY = await inTimeZone("America/New_York", () =>
    storedEvent(app.run(`googleEventBody(${JSON.stringify(timedTask)})`), "-05:00"));
  assert.equal(await inTimeZone("America/New_York", () => matches(fromLA)), true);
  assert.equal(await inTimeZone("America/Los_Angeles", () => matches(fromNY)), true);
});

test("moving a timed task to another day or time is still detected", async () => {
  const app = createApp({ google: () => json(200, {}) });
  await inTimeZone("America/New_York", () => {
    const event = storedEvent(app.run(`googleEventBody(${JSON.stringify(timedTask)})`), "-05:00");
    for (const change of [{ date: "2026-12-17" }, { time: "10:00" }]) {
      const task = JSON.stringify({ ...timedTask, ...change });
      assert.equal(app.run(`googleEventMatchesTask(${JSON.stringify(event)}, ${task})`), false, JSON.stringify(change));
    }
  });
});

test("an update keeps the event's time zone unless the task's time changed", async () => {
  const linked = (id, change) => ({ ...timedTask, ...change, id, googleEventId: `g-${id}`, googleAccountEmail: "a@example.com" });
  const tasks = [linked("renamed", { title: "Call the pharmacy" }), linked("moved", { time: "10:00" })];
  const laEvent = (task) => ({ ...storedEvent({
    summary: timedTask.title, description: "ADOS task · Health", transparency: "opaque",
    extendedProperties: { private: { daylightTaskId: task.id, daylightCategory: "Health", daylightCompleted: "false" } },
    start: { dateTime: "2026-12-16T09:00:00", timeZone: "America/Los_Angeles" },
    end: { dateTime: "2026-12-16T09:30:00", timeZone: "America/Los_Angeles" }
  }, "-08:00"), id: task.googleEventId });
  const app = createApp({ tasks, google: ({ method }) => method === "PATCH"
    ? json(200, {})
    : json(200, { items: tasks.map(laEvent), nextSyncToken: "s1" }) });
  app.signIn();
  await inTimeZone("America/New_York", () => app.run("syncGoogleCalendar({ quiet: true })"));
  const patches = Object.fromEntries(app.requests.filter((request) => request.method === "PATCH")
    .map((request) => [request.path.split("/").at(-1), request.body.start]));
  assert.deepEqual(patches["g-renamed"], { dateTime: "2026-12-16T09:00:00", timeZone: "America/Los_Angeles" });
  assert.deepEqual(patches["g-moved"], { dateTime: "2026-12-16T10:00:00", timeZone: "America/New_York" });
});
