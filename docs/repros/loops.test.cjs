"use strict";
// Repros for the ADOS review. Runs the real source files in a vm, no edits to the repo.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const vm = require("node:vm");

const ADOS = process.env.ADOS_DIR;
const req = createRequire(join(ADOS, "package.json"));
const { buildSync } = req("esbuild");

function loadApp(tz, initialTasks) {
  process.env.TZ = tz;
  const backupSource = buildSync({ entryPoints: [join(ADOS, "src", "backup.ts")], bundle: true,
    platform: "browser", format: "iife", globalName: "ADOSBackup", write: false }).outputFiles[0].text;
  const appSource = [backupSource, ...["task-merge.js", "calendar-ics.js", "analytics.js", "app.js"]
    .map((f) => readFileSync(join(ADOS, f), "utf8"))].join("\n");
  class Element {
    constructor() { this.listeners = {}; this.classList = { toggle() {}, add() {}, remove() {} };
      this.style = { setProperty() {} }; this.dataset = {}; this.value = ""; this.innerHTML = ""; }
    addEventListener() {} append() {} click() {} focus() {} reset() {}
  }
  const els = new Map();
  const storage = new Map([["daylight.tasks.v1", JSON.stringify(initialTasks)]]);
  const context = vm.createContext({
    window: { addEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false }),
      setTimeout: () => 1, clearTimeout() {}, setInterval() {} },
    document: { hidden: false, body: new Element(), addEventListener() {}, createElement: () => new Element(),
      querySelector: (s) => els.get(s) || (els.set(s, new Element()), els.get(s)) },
    navigator: {}, console, Date, Event, structuredClone, crypto: { randomUUID }, Intl,
    HTMLElement: Element, HTMLInputElement: Element, HTMLButtonElement: Element,
    localStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }
  });
  vm.runInContext(appSource, context);
  return context;
}

test("Google sync: one timed task ping-pongs between devices in two time zones", () => {
  const task = { id: "t1", title: "Call pharmacy", date: "2026-12-16", time: "09:00", category: "Health",
    completed: false, createdAt: 1 };
  const la = loadApp("America/Los_Angeles", [task]);
  const bodyLA = vm.runInContext(`googleEventBody(${JSON.stringify(task)})`, la);
  // What Google returns after device LA patches: an RFC3339 time with LA's offset.
  const eventAfterLA = { ...bodyLA, id: "g1",
    start: { dateTime: "2026-12-16T09:00:00-08:00", timeZone: bodyLA.start.timeZone },
    end: { dateTime: "2026-12-16T09:30:00-08:00", timeZone: bodyLA.end.timeZone } };
  const ny = loadApp("America/New_York", [task]);
  const matchesOnNY = vm.runInContext(`googleEventMatchesTask(${JSON.stringify(eventAfterLA)}, ${JSON.stringify(task)})`, ny);
  const bodyNY = vm.runInContext(`googleEventBody(${JSON.stringify(task)})`, ny);
  const eventAfterNY = { ...bodyNY, id: "g1",
    start: { dateTime: "2026-12-16T09:00:00-05:00", timeZone: bodyNY.start.timeZone },
    end: { dateTime: "2026-12-16T09:30:00-05:00", timeZone: bodyNY.end.timeZone } };
  const la2 = loadApp("America/Los_Angeles", [task]);
  const matchesOnLA = vm.runInContext(`googleEventMatchesTask(${JSON.stringify(eventAfterNY)}, ${JSON.stringify(task)})`, la2);
  console.log({ laSends: bodyLA.start, nySends: bodyNY.start, matchesOnNY, matchesOnLA });
  assert.equal(matchesOnNY, false, "NY sees LA's event as stale and PATCHes it");
  assert.equal(matchesOnLA, false, "LA sees NY's event as stale and PATCHes it back");
});

test("Google sync: the fetch window grows to the oldest dated task ever completed", () => {
  const app = loadApp("America/New_York", [
    { id: "old", title: "Done long ago", date: "2023-02-10", time: "", category: "Home", completed: true, createdAt: 1 },
    { id: "now", title: "Today", date: "2026-12-16", time: "", category: "Home", completed: false, createdAt: 2 }
  ]);
  const window = vm.runInContext("getGoogleSyncWindow()", app);
  console.log(window);
  assert.ok(window.timeMin.startsWith("2023-02"), "every 5-minute sync lists ~4 years of calendar events");
});

test("Task sync server: tombstones are never pruned", () => {
  const { applyOperations } = req("./azure-backend/src/task-state.js");
  let state = {};
  const deviceId = randomUUID();
  let sequence = 0;
  for (let i = 0; i < 2000; i += 1) {
    const id = `${1765843200000 + i}-abc${String(i).padStart(3, "0")}`;
    const fields = { title: "x", date: "", time: "", category: "Home", completed: true, createdAt: 1 };
    state = applyOperations(state, deviceId, [
      { sequence: ++sequence, id, type: "create", fields },
      { sequence: ++sequence, id, type: "delete", base: fields }
    ]);
  }
  const bytes = Buffer.byteLength(JSON.stringify(state.deleted));
  console.log({ liveTasks: state.tasks.length, tombstones: state.deleted.length, tombstoneBytes: bytes,
    deletesUntil950KB: Math.floor(950_000 / (bytes / state.deleted.length)) });
  assert.equal(state.tasks.length, 0);
  assert.equal(state.deleted.length, 2000);
});
