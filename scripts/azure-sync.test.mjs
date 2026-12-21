import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError } from "../sync-journal.mjs";
import taskState from "../azure-backend/src/task-state.js";

const source = (await readFile(new URL("../azure-sync.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const accountId = "11111111-1111-4111-8111-111111111111";
const googleAccountId = "google-test-account";
const googleIdToken = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.signature`;
const deviceId = "22222222-2222-4222-8222-222222222222";
const task = { id: "a", title: "task", date: "", time: "", category: "Personal", completed: false, createdAt: 1 };

function createClient({ response, initialRecord, timers = { setTimeout, clearTimeout }, native = true, fetchImpl } = {}) {
  const elements = new Map();
  const writes = [];
  let record = initialRecord || {
    accountId,
    tasks: [structuredClone(task)],
    journal: { deviceId, sequence: 0, operations: [], snapshot: [structuredClone(task)] }
  };
  const store = {
    read: () => structuredClone(record),
    write(value, updateView = false) { record = structuredClone(value); writes.push(updateView); },
    activeAccountId: () => accountId,
    localTasks: () => [],
    flush: async () => {},
    withLock: async (callback) => callback(),
    activate(value) { record = structuredClone(value); }
  };
  const intervals = [];
  const windowListeners = {};
  const documentListeners = {};
  const googleIdentity = {
    callback: null,
    initialize(options) { this.callback = options.callback; },
    renderButton() {}
  };
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) {
        elements.set(selector, {
          listeners: {}, hidden: false, disabled: false, textContent: "",
          addEventListener(type, handler) { this.listeners[type] = handler; }
        });
      }
      return elements.get(selector);
    },
    addEventListener(type, handler) { documentListeners[type] = handler; }
  };
  const context = vm.createContext({
    Capacitor: { isNativePlatform: () => native },
    applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError,
    document, window: {
      ADOSAccountStore: store,
      DAYLIGHT_GOOGLE_CLIENT_ID: "web-client-id",
      DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID: "android-web-client-id",
      ADOSGoogleIdentity: { signIn: async () => googleIdToken },
      google: { accounts: { id: googleIdentity } },
      addEventListener(type, handler) { windowListeners[type] = handler; }, dispatchEvent() {},
      setInterval(handler) { intervals.push(handler); } },
    navigator: { locks: { request: async (_name, callback) => callback() } },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => response })),
    crypto: { randomUUID: () => deviceId }, atob,
    structuredClone, TextEncoder, Date, Event, TypeError, console,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout
  });
  vm.runInContext(source, context);
  return { context, elements, writes, intervals, windowListeners, documentListeners, googleIdentity,
    record: () => structuredClone(record) };
}

function fakeTimers() {
  let nextId = 0;
  const pending = new Map();
  return {
    pending,
    setTimeout(fn, delay) { const id = ++nextId; pending.set(id, { fn, delay }); return id; },
    clearTimeout(id) { pending.delete(id); },
    async runNext() {
      const [id, timer] = pending.entries().next().value;
      pending.delete(id);
      timer.fn();
      await new Promise(setImmediate);
    }
  };
}

test("retries a lost acknowledgement without duplicating offline task edits", async () => {
  const local = { ...task, title: "offline edit" };
  const client = createClient({
    initialRecord: { accountId, tasks: [local], journal: { deviceId, sequence: 0, operations: [], snapshot: [task] } }
  });
  let server = { tasks: [task] };
  let requests = 0;
  client.context.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    server = taskState.applyOperations(server, body.deviceId, body.operations, {
      acknowledgedSequence: body.acknowledgedSequence
    });
    if (++requests === 1) throw new TypeError("Connection lost after server accepted the request");
    return { ok: true, status: 200, json: async () => ({
      accountId, tasks: server.tasks, sequence: server.sequences[deviceId], conflicts: server.conflicts
    }) };
  };
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await assert.rejects(vm.runInContext("synchronize()", client.context), /could not be reached/);
  assert.equal(client.record().journal.operations.length, 1);
  await vm.runInContext("synchronize()", client.context);
  assert.equal(requests, 2);
  assert.equal(client.record().journal.operations.length, 0);
  assert.equal(server.tasks.length, 1);
  assert.equal(server.tasks[0].title, "offline edit");
});

test("reconnects after a temporary offline startup and retries with backoff", async () => {
  const timers = fakeTimers();
  const client = createClient({ timers });
  let calls = 0;
  client.context.fetch = async () => {
    if (++calls < 3) throw new TypeError("offline");
    return { ok: true, status: 200, json: async () => ({ accountId: googleAccountId, tasks: [task] }) };
  };
  vm.runInContext('googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  assert.equal([...timers.pending.values()][0].delay, 5000);
  assert.match(client.elements.get("#sync-status").textContent, /Retrying automatically/);
  await timers.runNext();
  assert.equal([...timers.pending.values()][0].delay, 10000);
  await timers.runNext();
  assert.equal(vm.runInContext("accountId", client.context), googleAccountId);
  assert.equal(calls, 3);
});

test("Google task sync reconnects after starting offline", async () => {
  const timers = fakeTimers();
  let calls = 0;
  const client = createClient({
    native: false, timers,
    fetchImpl: async () => {
      if (++calls === 1) throw new TypeError("offline");
      return { ok: true, status: 200, json: async () => ({ accountId: googleAccountId, tasks: [task] }) };
    }
  });
  vm.runInContext('googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  assert.equal(vm.runInContext("accountId", client.context), "");
  assert.equal([...timers.pending.values()][0].delay, 5000);
  await timers.runNext();
  assert.equal(vm.runInContext("accountId", client.context), googleAccountId);
  assert.equal(client.record().tasks[0].title, task.title);
});

test("signing out during reconnect cannot reactivate the old account", async () => {
  const timers = fakeTimers();
  const client = createClient({ timers });
  let resolveFetch;
  client.context.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
  vm.runInContext('googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  await vm.runInContext("signOut()", client.context);
  resolveFetch({ ok: true, status: 200, json: async () => ({ accountId, tasks: [task] }) });
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("accountId", client.context), "");
  assert.equal(timers.pending.size, 0);
});

test("temporary server failures are retried without parsing an error page", async () => {
  const client = createClient();
  client.context.fetch = async () => ({ ok: false, status: 503, json: async () => { throw new SyntaxError("HTML"); } });
  await assert.rejects(vm.runInContext('apiRequest("token")', client.context), /temporarily unavailable/);
  client.context.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new TypeError("stream interrupted"); } });
  await assert.rejects(vm.runInContext('apiRequest("token")', client.context), /response was interrupted/);
});

test("an expired Google token requires an explicit sign-in", async () => {
  const client = createClient({ native: false });
  vm.runInContext('googleToken = "expired"; googleTokenExpires = Date.now() - 1', client.context);
  await assert.rejects(vm.runInContext("accessToken()", client.context), /Google session expired/);
  assert.equal(vm.runInContext("canReconnect()", client.context), false);
});

test("unchanged sync results do not notify task listeners", async () => {
  const client = createClient({ response: { accountId, tasks: [task], sequence: 0, conflicts: [] } });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await vm.runInContext("synchronize()", client.context);
  assert.deepEqual(client.writes, [false, false]);
});

test("remote changes update the visible tasks", async () => {
  const client = createClient({ response: { accountId, tasks: [{ ...task, completed: true }], sequence: 0, conflicts: [] } });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await vm.runInContext("synchronize()", client.context);
  assert.deepEqual(client.writes, [false, true]);
});

test("Android task sign-in verifies a Google ID token before connecting", async () => {
  const client = createClient({
    response: { accountId: googleAccountId, tasks: [task] }
  });
  const requests = [];
  client.context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ accountId: googleAccountId, tasks: [task] }) };
  };
  await client.elements.get("#sync-google-native").listeners.click();
  assert.equal(vm.runInContext("accountId", client.context), googleAccountId);
  assert.equal(client.elements.get("#sync-google-native").hidden, true);
  assert.match(requests[0].url, /\/google-signin$/);
  assert.deepEqual(JSON.parse(requests[0].options.body), { idToken: googleIdToken });
  vm.runInContext("clearTimeout(syncTimer)", client.context);
});

test("browser task sign-in uses the Google Identity callback", async () => {
  const client = createClient({
    native: false,
    response: { accountId: googleAccountId, tasks: [task] }
  });
  const requests = [];
  client.context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ accountId: googleAccountId, tasks: [task] }) };
  };
  await client.googleIdentity.callback({ credential: googleIdToken });
  assert.equal(vm.runInContext("accountId", client.context), googleAccountId);
  assert.equal(client.elements.get("#google-signin-button").hidden, true);
  assert.match(requests[0].url, /\/google-signin$/);
  assert.deepEqual(JSON.parse(requests[0].options.body), { idToken: googleIdToken });
  vm.runInContext("clearTimeout(syncTimer)", client.context);
});

test("an expired request from an old session cannot sign out a newer session", async () => {
  const client = createClient();
  let rejectSync;
  let syncStarted;
  client.context.pendingSync = new Promise((_, reject) => { rejectSync = reject; });
  const started = new Promise((resolve) => { syncStarted = resolve; });
  client.context.syncStarted = syncStarted;
  vm.runInContext(`
    accountId = "${accountId}";
    synchronize = () => { syncStarted(); return pendingSync; };
    scheduleSync(0);
  `, client.context);
  await started;
  vm.runInContext('generation += 1; setStatus("New session");', client.context);
  rejectSync(vm.runInContext('new ReauthenticationRequired("Old session expired")', client.context));
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("accountId", client.context), accountId);
  assert.equal(client.elements.get("#sync-status").textContent, "New session");
});

test("user recovery preserves a locally edited task rejected after a remote deletion", async () => {
  const edited = { ...task, completed: true };
  const client = createClient({
    response: { accountId, tasks: [], sequence: 1, conflicts: ["a"] },
    initialRecord: {
      accountId, tasks: [edited],
      journal: { deviceId, sequence: 0, operations: [], snapshot: [task] }
    }
  });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await assert.rejects(vm.runInContext("synchronize()", client.context), /Keep both versions/);
  assert.equal(client.elements.get("#sync-recover").hidden, false);
  await vm.runInContext("synchronize(true)", client.context);
  const recovered = client.record();
  assert.equal(recovered.tasks.length, 1);
  assert.notEqual(recovered.tasks[0].id, "a");
  assert.equal(recovered.tasks[0].completed, true);
  assert.equal(recovered.journal.operations[0].type, "create");
  assert.equal(client.elements.get("#sync-recover").hidden, true);
  vm.runInContext("clearTimeout(syncTimer)", client.context);
});

test("user recovery keeps both versions of a conflicting same-field edit", async () => {
  const local = { ...task, title: "local" };
  const remote = { ...task, title: "remote" };
  const client = createClient({
    response: { accountId, tasks: [remote], sequence: 1, conflicts: ["a"] },
    initialRecord: {
      accountId, tasks: [local],
      journal: { deviceId, sequence: 0, operations: [], snapshot: [task] }
    }
  });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await assert.rejects(vm.runInContext("synchronize()", client.context), /Keep both versions/);
  await vm.runInContext("synchronize(true)", client.context);
  const recovered = client.record();
  assert.deepEqual(recovered.tasks.map(({ title }) => title).sort(), ["local", "remote"]);
  assert.equal(recovered.journal.operations[0].type, "create");
  vm.runInContext("clearTimeout(syncTimer)", client.context);
});

test("a device beyond retention rebases without discarding local task changes", async () => {
  const local = { ...task, title: "offline edit" };
  const client = createClient({
    response: { accountId, tasks: [task], sequence: 0, conflicts: [], resetRequired: true },
    initialRecord: {
      accountId,
      tasks: [local],
      journal: { deviceId, sequence: 12, acknowledgedSequence: 12, operations: [], snapshot: [task] }
    }
  });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000`, client.context);
  await vm.runInContext("synchronize()", client.context);
  const rebased = client.record();
  assert.equal(rebased.tasks.length, 2);
  assert.ok(rebased.tasks.some((item) => item.title === "offline edit"));
  assert.equal(rebased.journal.acknowledgedSequence, 0);
  assert.equal(rebased.journal.operations[0].type, "create");
});

// Fires every automatic trigger the app has: the minute timer, coming online, focus and a task edit.
async function fireAutomaticTriggers(client, timers) {
  client.intervals[0]();
  client.windowListeners.online();
  client.documentListeners.visibilitychange();
  client.windowListeners["ados:tasks-changed"]();
  while (timers.pending.size) await timers.runNext();
}

test("a permanent connect failure is tried once, not on every timer tick or event", async () => {
  const timers = fakeTimers();
  let calls = 0;
  const client = createClient({ timers, fetchImpl: async () => {
    calls += 1;
    return { ok: false, status: 403, json: async () => ({ error: "This account cannot synchronize tasks." }) };
  } });
  vm.runInContext('googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  assert.equal(calls, 1);
  for (let tick = 0; tick < 10; tick += 1) await fireAutomaticTriggers(client, timers);
  assert.equal(calls, 1);
  assert.match(client.elements.get("#sync-status").textContent, /This account cannot synchronize tasks\..*paused until you select Sync now/);
  client.elements.get("#sync-now").listeners.click();
  await timers.runNext();
  assert.equal(calls, 2, "Sync now always tries again");
});

test("a backoff is not cut short by the minute timer, focus, coming online or task edits", async () => {
  const timers = fakeTimers();
  let calls = 0;
  const client = createClient({ timers, fetchImpl: async () => { calls += 1; throw new TypeError("offline"); } });
  vm.runInContext('googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  client.intervals[0]();
  client.windowListeners.online();
  client.documentListeners.visibilitychange();
  client.windowListeners["ados:tasks-changed"]();
  assert.equal(calls, 1);
  assert.equal(timers.pending.size, 1);
  const { delay } = [...timers.pending.values()][0];
  assert.ok(delay > 4000 && delay <= 5000, `the retry still waits for the backoff (${delay} ms)`);
});

test("a permanent rejection while syncing pauses, keeps the local change, and resumes on Sync now", async () => {
  const timers = fakeTimers();
  const local = { ...task, title: "offline edit" };
  let calls = 0;
  let reject = true;
  const client = createClient({
    timers,
    initialRecord: { accountId, tasks: [local], journal: { deviceId, sequence: 0, operations: [], snapshot: [task] } },
    fetchImpl: async (_url, options) => {
      calls += 1;
      if (reject) {
        return { ok: false, status: 413, json: async () => ({ error: "Task sync storage limit reached; your tasks remain on this device." }) };
      }
      const body = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({
        accountId, tasks: [local], sequence: body.operations.at(-1)?.sequence || body.acknowledgedSequence, conflicts: []
      }) };
    }
  });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)`, client.context);
  await timers.runNext();
  for (let tick = 0; tick < 10; tick += 1) await fireAutomaticTriggers(client, timers);
  assert.equal(calls, 1);
  assert.equal(client.record().journal.operations.length, 1, "the unsynced change is kept");
  assert.equal(client.record().tasks[0].title, "offline edit");

  reject = false;
  client.elements.get("#sync-now").listeners.click();
  await timers.runNext();
  assert.equal(calls, 2);
  assert.equal(client.record().journal.operations.length, 0);
  assert.equal(client.elements.get("#sync-status").textContent, "Tasks are synchronized.");
  client.intervals[0]();
  assert.equal(timers.pending.size, 1, "automatic syncing resumes after a success");
});

test("a busy server is retried, an out-of-sequence journal is not", async () => {
  const client = createClient();
  const isRetryable = (body) => {
    client.context.fetch = async () => ({ ok: false, status: 409, json: async () => body });
    return vm.runInContext('apiRequest("token").catch((error) => error instanceof RetryableSyncError)', client.context);
  };
  assert.equal(await isRetryable({ error: "Task sync is busy; try again." }), true);
  assert.equal(await isRetryable({ error: "Task operations are out of sequence.", reason: "out-of-sequence" }), false);
});

test("a task conflict shows Keep both versions without also pausing sync", async () => {
  const timers = fakeTimers();
  const client = createClient({
    timers,
    response: { accountId, tasks: [], sequence: 1, conflicts: ["a"] },
    initialRecord: { accountId, tasks: [{ ...task, completed: true }], journal: { deviceId, sequence: 0, operations: [], snapshot: [task] } }
  });
  vm.runInContext(`accountId = "${accountId}"; googleToken = "token"; googleTokenExpires = Date.now() + 60000; scheduleSync(0)`, client.context);
  await timers.runNext();
  assert.equal(client.elements.get("#sync-recover").hidden, false);
  assert.doesNotMatch(client.elements.get("#sync-status").textContent, /paused until you select Sync now/);
  await vm.runInContext("synchronize(true)", client.context);
  assert.equal(timers.pending.size, 1, "after Keep both versions, the recovered copy syncs automatically");
});
