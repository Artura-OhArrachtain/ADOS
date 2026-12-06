import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError } from "../sync-journal.mjs";
import taskState from "../azure-backend/src/task-state.js";

const source = (await readFile(new URL("../azure-sync.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const accountId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const task = { id: "a", title: "task", date: "", time: "", category: "Personal", completed: false, createdAt: 1 };

function createClient({ response, oauthResult, initialRecord, timers = { setTimeout, clearTimeout }, native = true,
  cachedWebAccount = null, fetchImpl } = {}) {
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
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, { addEventListener() {}, hidden: false, disabled: false, textContent: "" });
      return elements.get(selector);
    },
    addEventListener() {}
  };
  const context = vm.createContext({
    Capacitor: { isNativePlatform: () => native },
    GenericOAuth2: { authenticate: async () => oauthResult },
    InteractionRequiredAuthError: class extends Error {},
    PublicClientApplication: class {
      async initialize() {}
      async handleRedirectPromise() { return null; }
      getAllAccounts() { return cachedWebAccount ? [cachedWebAccount] : []; }
      async acquireTokenSilent() { return { accessToken: "token" }; }
    },
    applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError,
    document, window: { ADOSAccountStore: store, location: { origin: "https://example.test" }, addEventListener() {}, dispatchEvent() {}, setInterval() {} },
    navigator: { locks: { request: async (_name, callback) => callback() } },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => response })),
    crypto: { randomUUID: () => deviceId },
    structuredClone, TextEncoder, Date, Event, TypeError, console,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout
  });
  vm.runInContext(source, context);
  return { context, elements, writes, record: () => structuredClone(record) };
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
    server = taskState.applyOperations(server, body.deviceId, body.operations);
    if (++requests === 1) throw new TypeError("Connection lost after server accepted the request");
    return { ok: true, status: 200, json: async () => ({
      tasks: server.tasks, sequence: server.sequences[deviceId], conflicts: server.conflicts
    }) };
  };
  vm.runInContext(`accountId = "${accountId}"; nativeToken = "token"; nativeTokenExpires = Date.now() + 60000`, client.context);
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
    return { ok: true, status: 200, json: async () => ({ accountId, tasks: [task] }) };
  };
  vm.runInContext('nativeToken = "token"; nativeTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
  await timers.runNext();
  assert.equal([...timers.pending.values()][0].delay, 5000);
  assert.match(client.elements.get("#sync-status").textContent, /Retrying automatically/);
  await timers.runNext();
  assert.equal([...timers.pending.values()][0].delay, 10000);
  await timers.runNext();
  assert.equal(vm.runInContext("accountId", client.context), accountId);
  assert.equal(calls, 3);
});

test("restores a cached browser account after starting offline", async () => {
  const timers = fakeTimers();
  let calls = 0;
  const client = createClient({
    native: false, cachedWebAccount: { homeAccountId: "test" }, timers,
    fetchImpl: async () => {
      if (++calls === 1) throw new TypeError("offline");
      return { ok: true, status: 200, json: async () => ({ accountId, tasks: [task] }) };
    }
  });
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("accountId", client.context), "");
  assert.equal([...timers.pending.values()][0].delay, 5000);
  await timers.runNext();
  assert.equal(vm.runInContext("accountId", client.context), accountId);
  assert.equal(client.record().tasks[0].title, task.title);
});

test("signing out during reconnect cannot reactivate the old account", async () => {
  const timers = fakeTimers();
  const client = createClient({ timers });
  let resolveFetch;
  client.context.fetch = () => new Promise((resolve) => { resolveFetch = resolve; });
  vm.runInContext('nativeToken = "token"; nativeTokenExpires = Date.now() + 60000; scheduleSync(0)', client.context);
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

test("offline web token renewal is retryable while other auth errors remain visible", async () => {
  const webClient = createClient({ native: false });
  await new Promise(setImmediate);
  vm.runInContext(`
    msal = { acquireTokenSilent: async () => { throw { errorCode: "no_network_connectivity" }; } };
    webAccount = {};
  `, webClient.context);
  await assert.rejects(vm.runInContext("accessToken()", webClient.context), /sign-in server could not be reached/);
  vm.runInContext('msal.acquireTokenSilent = async () => { throw new Error("invalid configuration"); }', webClient.context);
  await assert.rejects(vm.runInContext("accessToken()", webClient.context), /invalid configuration/);
});

test("unchanged sync results do not notify task listeners", async () => {
  const client = createClient({ response: { accountId, tasks: [task] } });
  vm.runInContext(`accountId = "${accountId}"; nativeToken = "token"; nativeTokenExpires = Date.now() + 60000`, client.context);
  await vm.runInContext("synchronize()", client.context);
  assert.deepEqual(client.writes, [false, false]);
});

test("remote changes update the visible tasks", async () => {
  const client = createClient({ response: { accountId, tasks: [{ ...task, completed: true }] } });
  vm.runInContext(`accountId = "${accountId}"; nativeToken = "token"; nativeTokenExpires = Date.now() + 60000`, client.context);
  await vm.runInContext("synchronize()", client.context);
  assert.deepEqual(client.writes, [false, true]);
});

test("Android sign-in reads AppAuth's nested absolute token expiration", async () => {
  const client = createClient({
    response: { accountId, tasks: [task] },
    oauthResult: { access_token: "token", access_token_response: { expires_at: Date.now() + 600_000 } }
  });
  await vm.runInContext("signIn()", client.context);
  assert.equal(vm.runInContext("accountId", client.context), accountId);
  assert.equal(client.elements.get("#sync-sign-in").hidden, true);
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
    response: { tasks: [], sequence: 1, conflicts: ["a"] },
    initialRecord: {
      accountId, tasks: [edited],
      journal: { deviceId, sequence: 0, operations: [], snapshot: [task] }
    }
  });
  vm.runInContext(`accountId = "${accountId}"; nativeToken = "token"; nativeTokenExpires = Date.now() + 60000`, client.context);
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
    response: { tasks: [remote], sequence: 1, conflicts: ["a"] },
    initialRecord: {
      accountId, tasks: [local],
      journal: { deviceId, sequence: 0, operations: [], snapshot: [task] }
    }
  });
  vm.runInContext(`accountId = "${accountId}"; nativeToken = "token"; nativeTokenExpires = Date.now() + 60000`, client.context);
  await assert.rejects(vm.runInContext("synchronize()", client.context), /Keep both versions/);
  await vm.runInContext("synchronize(true)", client.context);
  const recovered = client.record();
  assert.deepEqual(recovered.tasks.map(({ title }) => title).sort(), ["local", "remote"]);
  assert.equal(recovered.journal.operations[0].type, "create");
  vm.runInContext("clearTimeout(syncTimer)", client.context);
});
