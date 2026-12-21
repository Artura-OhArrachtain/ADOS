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

function createApp(initialTasks, initialTime = "2026-12-04T10:00:00", shared = null) {
  let now = new Date(initialTime).getTime();
  class Clock extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() { return now; }
  }
  class Element {
    constructor() {
      this.listeners = {};
      this.classList = { toggle() {}, add() {}, remove() {} };
      this.style = { setProperty(name, value) { this[name] = value; } };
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
  class Input extends Element {}
  class Button extends Element {}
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
  const storage = shared?.storage || new Map([["daylight.tasks.v1", JSON.stringify(initialTasks)]]);
  const window = {
    listeners: {},
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); },
    dispatchEvent(event) { for (const handler of this.listeners[event.type] || []) handler(event); },
    matchMedia() { return { matches: false }; },
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval(handler) { this.interval = handler; }
  };
  const context = vm.createContext({
    window, document, navigator: shared ? { locks: shared.locks } : {}, console, Date: Clock, Event, URL, structuredClone,
    crypto: { randomUUID },
    HTMLElement: Element, HTMLInputElement: Input, HTMLButtonElement: Button,
    localStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key)
    }
  });
  vm.runInContext(appSource, context);
  return {
    context, document, window, storage, Input,
    advance(time) { now = new Date(time).getTime(); },
    tasks() { return JSON.parse(storage.get("daylight.tasks.v1")); }
  };
}

function task(id, date, completed = false, time = "") {
  return { id, title: id, date, completed, time, category: "Personal", createdAt: 1 };
}

function sharedStorage(initialTasks) {
  let tail = Promise.resolve();
  return {
    storage: new Map([["daylight.tasks.v1", JSON.stringify(initialTasks)]]),
    locks: {
      request(_name, callback) {
        const result = tail.then(callback);
        tail = result.catch(() => {});
        return result;
      }
    }
  };
}

test("dark theme persists and existing themes remain selectable", () => {
  const shared = sharedStorage([]);
  const first = createApp([], undefined, shared);
  vm.runInContext('applyTheme("dark")', first.context);
  assert.equal(first.storage.get("daylight.theme.v1"), "dark");
  assert.equal(first.document.body.dataset.theme, "dark");
  const reloaded = createApp([], undefined, shared);
  assert.equal(reloaded.document.body.dataset.theme, "dark");
  assert.equal(reloaded.document.querySelector("#theme-select").value, "dark");
  vm.runInContext('applyTheme("lavender")', reloaded.context);
  assert.equal(reloaded.document.body.dataset.theme, "lavender");
  assert.equal(reloaded.storage.get("daylight.theme.v1"), "lavender");
});

test("custom colors persist, preserve preset themes and reject low-contrast buttons", () => {
  const shared = sharedStorage([]);
  const first = createApp([], undefined, shared);
  vm.runInContext('applyTheme("custom")', first.context);
  const page = first.document.querySelector("#custom-page-color");
  const accent = first.document.querySelector("#custom-accent-color");
  page.value = "#101820";
  accent.value = "#303080";
  page.listeners.change[0]();
  const second = createApp([], undefined, shared);
  assert.equal(second.document.body.dataset.theme, "custom");
  assert.equal(second.document.body.dataset.customTone, "dark");
  assert.equal(second.document.body.style["--custom-page"], "#101820");
  accent.value = "#ffffff";
  accent.listeners.change[0]();
  assert.equal(accent.value, "#303080");
  vm.runInContext('applyTheme("garden")', first.context);
  assert.equal(first.document.body.dataset.theme, "garden");
});

test("local insights record check-offs and rollover once per task and day", async () => {
  const shared = sharedStorage([task("late", "2026-12-03"), task("done", "")]);
  const first = createApp([], undefined, shared);
  await first.window.ADOSAccountStore.flush();
  const checkbox = new first.Input();
  checkbox.dataset = { action: "toggle", id: "done" };
  checkbox.checked = true;
  first.document.listeners.change[0]({ target: checkbox });
  await first.window.ADOSAccountStore.flush();
  checkbox.checked = false;
  first.document.listeners.change[0]({ target: checkbox });
  checkbox.checked = true;
  first.document.listeners.change[0]({ target: checkbox });
  await first.window.ADOSAccountStore.flush();
  const day = JSON.parse(shared.storage.get("ados.analytics.v1.guest")).days["2026-12-04"];
  assert.deepEqual(day.completed, ["done"]);
  assert.deepEqual(day.rolled, ["late"]);
  assert.match(first.document.querySelector("#analytics-days").innerHTML, /<td>1<\/td><td>1<\/td>/);
  assert.equal(shared.storage.has("ados.analytics.v1.account"), false);
});

test("calendar import skips UIDs too long for task sync", () => {
  const app = createApp([]);
  const result = vm.runInContext(`importCalendarText([
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT", "UID:" + "a".repeat(1024), "SUMMARY:Valid", "DTSTART;VALUE=DATE:20261205", "END:VEVENT",
    "BEGIN:VEVENT", "UID:" + "b".repeat(1025), "SUMMARY:Too long", "DTSTART;VALUE=DATE:20261205", "END:VEVENT",
    "END:VCALENDAR"
  ].join("\\n"))`, app.context);
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 1);
  assert.equal(vm.runInContext("tasks.length", app.context), 1);
});

test("JSON restore merges tasks into the signed-in account without overwriting existing IDs", async () => {
  const shared = sharedStorage([]);
  const app = createApp([], undefined, shared);
  const account = "account";
  const original = task("existing", "", true);
  const imported = task("new", "", false);
  app.window.ADOSAzureSync = { accountId: () => account, accessToken: async () => "token" };
  app.context.confirm = () => true;
  app.context.fetch = async () => ({ ok: true, json: async () => ({ items: 1, notebooks: 0, entries: 0, skipped: 0 }) });
  app.context.Event = Event;
  app.context.record = { accountId: account, tasks: [original], journal: {} };
  vm.runInContext("window.ADOSAccountStore.activate(record)", app.context);
  const input = app.document.querySelector("#backup-import-file");
  const backup = { format: "ados-backup", version: 1,
    tasks: [{ ...original, title: "Do not replace" }, imported], pal: { items: [], notebooks: [] } };
  input.files = [{ size: 100, text: async () => JSON.stringify(backup) }];
  await input.listeners.change[0]();
  const record = JSON.parse(shared.storage.get(`ados.sync.account.v1.${account}`));
  assert.equal(record.tasks.length, 2);
  assert.equal(record.tasks[0].title, original.title);
  assert.equal(record.tasks[1].id, "new");
});

test("JSON export includes tasks and Pal data", async () => {
  const shared = sharedStorage([]);
  const app = createApp([], undefined, shared);
  app.window.ADOSAzureSync = { accountId: () => "account", accessToken: async () => "token" };
  app.context.record = { accountId: "account", tasks: [task("completed", "", true)], journal: {} };
  vm.runInContext("window.ADOSAccountStore.activate(record)", app.context);
  const pal = { items: [{ id: "synthetic" }], notebooks: [] };
  app.context.fetch = async () => ({ ok: true, json: async () => pal });
  let blob;
  app.context.Blob = Blob;
  app.context.TextEncoder = TextEncoder;
  app.context.URL = { createObjectURL(value) { blob = value; return "blob:test"; }, revokeObjectURL() {} };
  await app.document.querySelector("#backup-export").listeners.click[0]();
  const backup = JSON.parse(await blob.text());
  assert.deepEqual(backup.tasks, [task("completed", "", true)]);
  assert.deepEqual(backup.pal, pal);
});

test("JSON restore does not write tasks after an invalid Pal response or account change", async () => {
  for (const changeAccount of [false, true]) {
    const shared = sharedStorage([]);
    const app = createApp([], undefined, shared);
    let account = "account";
    app.window.ADOSAzureSync = { accountId: () => account, accessToken: async () => "token" };
    app.context.confirm = () => true;
    app.context.fetch = async () => {
      if (changeAccount) {
        account = "other";
        app.window.dispatchEvent(new Event("ados:sync-auth-changed"));
      }
      return { ok: true, json: async () => changeAccount ? { items: 0, notebooks: 0, entries: 0, skipped: 0 } : {} };
    };
    app.context.record = { accountId: "account", tasks: [], journal: {} };
    vm.runInContext("window.ADOSAccountStore.activate(record)", app.context);
    const input = app.document.querySelector("#backup-import-file");
    const backup = { format: "ados-backup", version: 1, tasks: [task("new", "")], pal: { items: [], notebooks: [] } };
    input.files = [{ size: 100, text: async () => JSON.stringify(backup) }];
    await input.listeners.change[0]();
    assert.deepEqual(JSON.parse(shared.storage.get("ados.sync.account.v1.account")).tasks, []);
  }
});

test("concurrent tabs merge independent edits without losing new tasks", async () => {
  const shared = sharedStorage([task("a", "2026-12-04")]);
  const first = createApp([], undefined, shared);
  const second = createApp([], undefined, shared);
  vm.runInContext('tasks[0].completed = true; saveTasks()', first.context);
  vm.runInContext('tasks[0].time = "11:00"; tasks.push({id:"b", title:"b", date:"", time:"", category:"Personal", completed:false, createdAt:2}); saveTasks()', second.context);
  await Promise.all([first.window.ADOSAccountStore.flush(), second.window.ADOSAccountStore.flush()]);
  assert.deepEqual(first.tasks(), [task("a", "2026-12-04", true, "11:00"), { ...task("b", ""), createdAt: 2 }]);
});

test("deleting an unchanged task ignores object property order", () => {
  const app = createApp([]);
  const original = task("a", "2026-12-04");
  const reordered = Object.fromEntries(Object.entries(original).reverse());
  const result = app.context.mergeTaskChanges([original], [], [reordered]);
  assert.equal(result.tasks.length, 0);
  assert.equal(result.conflicts, 0);
});

test("completed tasks page locally before loading and reopening archived tasks", async () => {
  const account = "account-1";
  const completed = Array.from({ length: 51 }, (_, index) =>
    ({ ...task(`done-${index}`, "2026-12-04", true), completedAt: index + 1 })
  );
  const archived = { ...task("archived-task", "2025-01-01", true), completedAt: 1 };
  const app = createApp(completed);
  vm.runInContext(`activeAccountId = "${account}"`, app.context);
  app.context.window.ADOSAzureSync = { accountId: () => account, accessToken: async () => "token" };
  app.context.render();
  const list = app.document.querySelector("#completed-task-list");
  assert.equal((list.innerHTML.match(/<article /g) || []).length, 50);

  const requests = [];
  app.context.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true, status: 200,
      json: async () => options.method === "GET"
        ? { tasks: [archived], continuationToken: null }
        : { taskId: archived.id }
    };
  };
  await app.context.showMoreCompleted();
  assert.equal(requests.length, 0);
  await app.context.showMoreCompleted();
  assert.equal(requests[0].options.method, "GET");
  assert.match(list.innerHTML, /archived-task/);

  await app.context.changeArchivedTask("restore", archived, app.document.querySelector("#completed-show-more"));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(({ options }) => options?.method), ["GET", "POST"]);
  assert.deepEqual(JSON.parse(requests[1].options.body), { action: "restore", id: "archived-task" });
  assert.doesNotMatch(list.innerHTML, /archived-task/);
});

test("concurrent conflicting edits preserve the other tab's task and a local copy", async () => {
  const shared = sharedStorage([task("a", "2026-12-04")]);
  const first = createApp([], undefined, shared);
  const second = createApp([], undefined, shared);
  vm.runInContext('tasks[0].title = "first"; saveTasks()', first.context);
  vm.runInContext('tasks[0].title = "second"; saveTasks()', second.context);
  await Promise.all([first.window.ADOSAccountStore.flush(), second.window.ADOSAccountStore.flush()]);
  const saved = first.tasks();
  assert.deepEqual(saved.map(({ title }) => title).sort(), ["first", "second"]);
  assert.notEqual(saved[0].id, saved[1].id);
});

test("a conflicting deletion does not delete the preserved task's Google event", async () => {
  const original = { ...task("a", "2026-12-04"), googleEventId: "event-id", googleAccountEmail: "user@example.test" };
  const shared = sharedStorage([original]);
  const editor = createApp([], undefined, shared);
  const deleter = createApp([], undefined, shared);
  vm.runInContext('tasks[0].title = "edited"; saveTasks()', editor.context);
  vm.runInContext('const deleted = tasks[0]; tasks = []; saveTasks({ deletedTask: deleted })', deleter.context);
  await Promise.all([editor.window.ADOSAccountStore.flush(), deleter.window.ADOSAccountStore.flush()]);
  assert.equal(deleter.tasks()[0].title, "edited");
  assert.equal(shared.storage.has("daylight.google.delete-queue.v1"), false);
});

test("a successfully saved task deletion queues its Google event", async () => {
  const original = { ...task("a", "2026-12-04"), googleEventId: "event-id", googleAccountEmail: "user@example.test" };
  const shared = sharedStorage([original]);
  const app = createApp([], undefined, shared);
  vm.runInContext('const deleted = tasks[0]; tasks = []; saveTasks({ deletedTask: deleted })', app.context);
  await app.window.ADOSAccountStore.flush();
  assert.deepEqual(app.tasks(), []);
  assert.deepEqual(JSON.parse(shared.storage.get("daylight.google.delete-queue.v1")), [
    { eventId: "event-id", accountEmail: "user@example.test" }
  ]);
});

test("warns before closing a tab while task changes are waiting to be saved", async () => {
  const shared = sharedStorage([task("a", "2026-12-04")]);
  const app = createApp([], undefined, shared);
  vm.runInContext('tasks[0].completed = true; saveTasks()', app.context);
  let prevented = false;
  const event = { preventDefault() { prevented = true; }, returnValue: undefined };
  app.window.listeners.beforeunload[0](event);
  assert.equal(prevented, true);
  await app.window.ADOSAccountStore.flush();
  prevented = false;
  app.window.listeners.beforeunload[0](event);
  assert.equal(prevented, false);
});

test("reopening rolls overdue tasks forward without changing completed, future or undated tasks", () => {
  const app = createApp([
    task("old", "2026-11-01", false, "11:00"),
    task("done", "2026-12-03", true),
    task("future", "2026-12-05"),
    task("undated", "")
  ]);
  assert.deepEqual(app.tasks().map(({ id, date, completed, time }) => ({ id, date, completed, time })), [
    { id: "old", date: "2026-12-04", completed: false, time: "11:00" },
    { id: "done", date: "2026-12-03", completed: true, time: "" },
    { id: "future", date: "2026-12-05", completed: false, time: "" },
    { id: "undated", date: "", completed: false, time: "" }
  ]);
  assert.match(app.document.querySelector("#today-task-list").innerHTML, /old/);
  assert.match(app.document.querySelector("#planner-task-list").innerHTML, /old/);
});

test("a day change refreshes the UI, saves and syncs once, and resets reminders", () => {
  const app = createApp([task("open", "2026-12-04", false, "09:00"), task("done", "2026-12-04", true)]);
  let changes = 0;
  app.window.addEventListener("ados:tasks-changed", () => changes++);
  app.advance("2026-12-05T08:00:00");
  app.window.interval();
  assert.equal(app.tasks()[0].date, "2026-12-05");
  assert.equal(app.tasks()[1].date, "2026-12-04");
  assert.equal(app.document.querySelector("#task-date").value, "2026-12-05");
  assert.match(app.document.querySelector("#planner-task-list").innerHTML, /open/);
  assert.equal(vm.runInContext('remindedTasks.has("open")', app.context), false);
  assert.equal(changes, 1);
  app.window.interval();
  assert.equal(changes, 1);
  app.advance("2026-12-07T08:00:00");
  app.document.listeners.visibilitychange[0]();
  assert.equal(app.tasks()[0].date, "2026-12-07");
});

test("uncompleting an old task and importing past events makes them actionable today", () => {
  const app = createApp([task("done", "2026-12-02", true)]);
  const input = new app.Input();
  input.dataset = { action: "toggle", id: "done" };
  input.checked = false;
  app.document.listeners.change[0]({ target: input });
  assert.equal(app.tasks()[0].date, "2026-12-04");
  vm.runInContext(`importCalendarText("BEGIN:VCALENDAR\\nBEGIN:VEVENT\\nUID:past\\nSUMMARY:Imported\\nDTSTART;VALUE=DATE:20261201\\nEND:VEVENT\\nEND:VCALENDAR"); saveTasks()`, app.context);
  assert.equal(app.tasks()[1].date, "2026-12-04");
});

test("day changes preserve a different selected planner date and an edited task date", () => {
  const app = createApp([task("open", "2026-12-04")]);
  vm.runInContext('selectedDate = "2026-12-20"', app.context);
  app.document.querySelector("#task-date").value = "2026-12-21";
  app.advance("2026-12-05T08:00:00");
  app.window.interval();
  assert.equal(vm.runInContext("selectedDate", app.context), "2026-12-20");
  assert.equal(app.document.querySelector("#task-date").value, "2026-12-21");
});

test("calendar sync updates the existing event even when its old date is outside the sync window", async () => {
  const app = createApp([{ ...task("old", "2026-01-01"), googleEventId: "event-id", googleAccountEmail: "user@example.test" }]);
  const calls = [];
  app.context.api = async (path, options = {}) => {
    calls.push({ path, method: options.method || "GET", body: options.body });
    if (!options.method) return { id: "event-id", start: { date: "2026-01-01" } };
    return {};
  };
  vm.runInContext(`
    googleAccountEmail = "user@example.test";
    googleAccessToken = "token";
    googleTokenExpiresAt = Date.now() + 600000;
    listGoogleEvents = async () => [];
    googleApiRequest = api;
  `, app.context);
  await vm.runInContext("syncGoogleCalendar({ quiet: true })", app.context);
  assert.deepEqual(calls.map(({ method }) => method), ["GET", "PATCH"]);
  assert.equal(calls[1].body.start.date, "2026-12-04");
  assert.equal(Object.hasOwn(calls[1].body, "reminders"), false);
});

test("calendar event payloads do not manage Google reminders", () => {
  const app = createApp([task("timed", "2026-12-04", false, "09:00")]);
  const body = vm.runInContext("googleEventBody(tasks[0])", app.context);
  assert.equal(Object.hasOwn(body, "reminders"), false);
});

test("calendar sync recreates an event only when its saved ID no longer exists", async () => {
  const app = createApp([{ ...task("old", "2026-01-01"), googleEventId: "gone", googleAccountEmail: "user@example.test" }]);
  const methods = [];
  app.context.api = async (_path, options = {}) => {
    methods.push(options.method || "GET");
    if (!options.method) throw Object.assign(new Error("Not found"), { status: 404 });
    return { id: "new-id" };
  };
  vm.runInContext(`
    googleAccountEmail = "user@example.test";
    googleAccessToken = "token";
    googleTokenExpiresAt = Date.now() + 600000;
    listGoogleEvents = async () => [];
    googleApiRequest = api;
  `, app.context);
  await vm.runInContext("syncGoogleCalendar({ quiet: true })", app.context);
  assert.deepEqual(methods, ["GET", "POST"]);
  assert.equal(app.tasks()[0].googleEventId, "new-id");
});

test("a disconnected Google Calendar view is restored from its local snapshot", () => {
  const shared = sharedStorage([]);
  const email = "user@example.test";
  shared.storage.set("daylight.google.email.v1", email);
  shared.storage.set(`daylight.google.events.v1.${encodeURIComponent(email)}`, JSON.stringify({
    updatedAt: Date.parse("2026-12-04T09:00:00"),
    events: [{ id: "saved", summary: "Saved Google event", start: { date: "2026-12-04" } }]
  }));
  const app = createApp([], undefined, shared);
  assert.match(app.document.querySelector("#google-event-list").innerHTML, /Saved Google event/);
  assert.match(app.document.querySelector("#google-connection-status").textContent, /saved calendar view/i);

  vm.runInContext(`
    googleEvents = [{ id: "updated", summary: "Updated event", start: { dateTime: "2026-12-04T10:00:00" } }];
    saveGoogleEventSnapshot(googleEvents);
  `, app.context);
  const saved = JSON.parse(shared.storage.get(`daylight.google.events.v1.${encodeURIComponent(email)}`));
  assert.deepEqual(saved.events.map(({ id, summary }) => ({ id, summary })), [
    { id: "updated", summary: "Updated event" }
  ]);
});

test("Google sync replaces the saved window without discarding events outside it", async () => {
  const shared = sharedStorage([]);
  const email = "user@example.test";
  shared.storage.set("daylight.google.email.v1", email);
  const snapshotKey = `daylight.google.events.v1.${encodeURIComponent(email)}`;
  shared.storage.set(snapshotKey, JSON.stringify({
    updatedAt: Date.parse("2026-12-04T09:00:00"),
    events: [
      { id: "outside", summary: "Older imprint", start: { date: "2026-01-01" } },
      { id: "removed", summary: "Removed event", start: { date: "2026-12-04" } }
    ]
  }));
  const app = createApp([], undefined, shared);
  vm.runInContext(`
    googleAccessToken = "token";
    googleTokenExpiresAt = Date.now() + 600000;
    listGoogleEvents = async () => [
      { id: "new", summary: "New event", start: { date: "2026-12-05" } }
    ];
    googleApiRequest = async () => ({});
  `, app.context);
  await vm.runInContext("syncGoogleCalendar({ quiet: true })", app.context);

  const saved = JSON.parse(shared.storage.get(snapshotKey));
  assert.deepEqual(saved.events.map(({ id }) => id).sort(), ["new", "outside"]);
});
