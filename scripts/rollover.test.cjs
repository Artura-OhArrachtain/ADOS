"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const appSource = readFileSync(join(__dirname, "..", "app.js"), "utf8");

function createApp(initialTasks, initialTime = "2026-12-04T10:00:00") {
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
      this.style = {};
      this.dataset = {};
      this.value = "";
      this.innerHTML = "";
    }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    append() {}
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
  const storage = new Map([["daylight.tasks.v1", JSON.stringify(initialTasks)]]);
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
    window, document, navigator: {}, console, Date: Clock, Event,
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
