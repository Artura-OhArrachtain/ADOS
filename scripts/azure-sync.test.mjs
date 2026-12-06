import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError } from "../sync-journal.mjs";

const source = (await readFile(new URL("../azure-sync.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const accountId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const task = { id: "a", title: "task", date: "", time: "", category: "Personal", completed: false, createdAt: 1 };

function createClient({ response, oauthResult, initialRecord } = {}) {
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
    Capacitor: { isNativePlatform: () => true },
    GenericOAuth2: { authenticate: async () => oauthResult },
    InteractionRequiredAuthError: class extends Error {},
    PublicClientApplication: class {},
    applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError,
    document, window: { ADOSAccountStore: store, addEventListener() {}, dispatchEvent() {}, setInterval() {} },
    navigator: { locks: { request: async (_name, callback) => callback() } },
    fetch: async () => ({ ok: true, json: async () => response }),
    crypto: { randomUUID: () => deviceId },
    structuredClone, TextEncoder, Date, Event, console, setTimeout, clearTimeout
  });
  vm.runInContext(source, context);
  return { context, elements, writes, record: () => structuredClone(record) };
}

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
