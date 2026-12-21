"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { applyOperations, SyncError } = require("../src/task-state");
const { createTaskStore } = require("../src/task-store");

const firstDevice = "de305d54-75b4-431b-adb2-eb6b9e546014";
const secondDevice = "7e14b542-75b4-431b-adb2-eb6b9e546014";
const task = {
  title: "Pay bill", date: "2026-12-01", time: "09:00", category: "Personal",
  completed: false, createdAt: 1
};
const create = (sequence, id = "task-1") => ({ sequence, id, type: "create", fields: task });

test("retries are idempotent and device sequences must not skip operations", () => {
  const first = applyOperations({}, firstDevice, [create(1)]);
  const replay = applyOperations(first, firstDevice, [create(1)]);
  assert.deepEqual(replay.tasks, first.tasks);
  assert.throws(() => applyOperations(first, firstDevice, [create(3, "task-2")]), (error) =>
    error instanceof SyncError && error.status === 409 && error.reason === "out-of-sequence"
  );
  assert.throws(() => applyOperations({}, firstDevice, [create(1), create(1, "task-2")]), SyncError);
});

test("conflict receipts remain replayable until the device acknowledges them", () => {
  const initial = applyOperations({}, firstDevice, [create(1)]);
  const conflict = applyOperations(initial, secondDevice, [create(1)]);
  assert.deepEqual(conflict.conflicts, ["task-1"]);
  assert.deepEqual(applyOperations(conflict, secondDevice, [create(1)]).conflicts, ["task-1"]);

  const acknowledged = applyOperations(conflict, secondDevice, [], {
    acknowledgedSequence: 1,
    now: Date.now() + 1
  });
  assert.equal(acknowledged.conflictReceipts[secondDevice], undefined);
  assert.deepEqual(applyOperations(acknowledged, secondDevice, [create(1)]).conflicts, []);
});

test("tombstones and device records stay bounded across 10,000 create/delete cycles", () => {
  const day = 24 * 60 * 60 * 1000;
  const deviceId = firstDevice;
  let now = Date.UTC(2000, 0, 1);
  let sequence = 0;
  let state = {};
  let midpointBytes = 0;
  const fields = { ...task, completed: false };
  const documentBytes = (value) => Buffer.byteLength(JSON.stringify({
    tasks: value.tasks,
    deleted: value.deleted,
    sequences: value.sequences,
    acknowledgements: value.acknowledgements,
    deviceLastSeen: value.deviceLastSeen,
    conflictReceipts: value.conflictReceipts
  }));

  for (let index = 0; index < 10_000; index += 1) {
    now += day;
    const id = `task-${index}`;
    state = applyOperations(state, deviceId, [
      { sequence: sequence + 1, id, type: "create", fields },
      { sequence: sequence + 2, id, type: "delete", base: fields }
    ], { now, acknowledgedSequence: sequence });
    sequence += 2;
    if (index === 5_000) midpointBytes = documentBytes(state);
  }

  assert.equal(state.tasks.length, 0);
  assert.ok(state.deleted.length <= 91);
  assert.ok(documentBytes(state) <= midpointBytes + 1024);
});

test("concurrent changes to different fields merge and deleted tasks do not return", () => {
  let state = applyOperations({}, firstDevice, [create(1)]);
  state = applyOperations(state, firstDevice, [{ sequence: 2, id: "task-1", type: "update", fields: { completed: true } }]);
  state = applyOperations(state, secondDevice, [{ sequence: 1, id: "task-1", type: "update", fields: { date: "2026-12-04" } }]);
  assert.equal(state.tasks[0].completed, true);
  assert.equal(state.tasks[0].date, "2026-12-04");
  state = applyOperations(state, firstDevice, [{ sequence: 3, id: "task-1", type: "delete" }]);
  state = applyOperations(state, secondDevice, [{ sequence: 2, id: "task-1", type: "update", fields: { completed: false } }]);
  assert.deepEqual(state.tasks, []);
  assert.deepEqual(state.conflicts, ["task-1"]);
  const retry = applyOperations(state, secondDevice, [{ sequence: 2, id: "task-1", type: "update", fields: { completed: false } }]);
  assert.deepEqual(retry.conflicts, ["task-1"]);
  assert.deepEqual(retry.tasks, []);
});

test("operations following a conflicting create cannot modify the other device's task", () => {
  const initial = applyOperations({}, firstDevice, [create(1)]);
  const operations = [
    create(1),
    { sequence: 2, id: "task-1", type: "update", fields: { title: "other version" } },
    { sequence: 3, id: "task-1", type: "delete" }
  ];
  const result = applyOperations(initial, secondDevice, operations);
  assert.equal(result.tasks[0].title, task.title);
  assert.deepEqual(result.conflicts, ["task-1", "task-1", "task-1"]);
  const retry = applyOperations(result, secondDevice, operations);
  assert.deepEqual(retry.conflicts, result.conflicts);
  assert.deepEqual(retry.tasks, result.tasks);
});

test("concurrent same-field edits and delete versus edit preserve the remote task", () => {
  let state = applyOperations({}, firstDevice, [create(1)]);
  state = applyOperations(state, firstDevice, [
    { sequence: 2, id: "task-1", type: "update", fields: { title: "remote" }, base: { title: task.title } }
  ]);
  const update = { sequence: 1, id: "task-1", type: "update", fields: { title: "local" }, base: { title: task.title } };
  const conflicted = applyOperations(state, secondDevice, [update]);
  assert.equal(conflicted.tasks[0].title, "remote");
  assert.deepEqual(conflicted.conflicts, ["task-1"]);
  assert.deepEqual(applyOperations(conflicted, secondDevice, [update]).conflicts, ["task-1"]);

  const thirdDevice = "3e14b542-75b4-431b-adb2-eb6b9e546014";
  const deleted = applyOperations(state, thirdDevice, [
    { sequence: 1, id: "task-1", type: "delete", base: task }
  ]);
  assert.equal(deleted.tasks[0].title, "remote");
  assert.deepEqual(deleted.conflicts, ["task-1"]);
});

test("base-aware updates merge independent changes and allow equal concurrent values", () => {
  let state = applyOperations({}, firstDevice, [create(1)]);
  state = applyOperations(state, firstDevice, [
    { sequence: 2, id: "task-1", type: "update", fields: { completed: true }, base: { completed: false } }
  ]);
  state = applyOperations(state, secondDevice, [
    { sequence: 1, id: "task-1", type: "update", fields: { date: "2026-12-04", completed: true }, base: { date: task.date, completed: false } }
  ]);
  assert.deepEqual(state.conflicts, []);
  assert.equal(state.tasks[0].completed, true);
  assert.equal(state.tasks[0].date, "2026-12-04");
  assert.throws(() => applyOperations(state, secondDevice, [
    { sequence: 2, id: "task-1", type: "update", fields: { title: "x" }, base: { date: task.date } }
  ]), SyncError);
});

test("rejects malformed, oversized and invalid task data without accepting partial work", () => {
  for (const fields of [
    { ...task, date: "2026-02-31" },
    { ...task, time: "25:00" },
    { ...task, title: "x".repeat(121) },
    { ...task, category: "other" },
    { ...task, extra: true }
  ]) {
    assert.throws(() => applyOperations({}, firstDevice, [{ ...create(1), fields }]), SyncError);
  }
  assert.throws(() => applyOperations({}, firstDevice, [create(1), create(3)]), SyncError);
});

test("store retries conflicting writes without losing another device's changes", async () => {
  let state = null;
  let injectedConflict = false;
  const container = {
    items: {
      async create(value) {
        state = { ...structuredClone(value), _etag: "1" };
      }
    },
    item(_id, userId) {
      assert.equal(userId, "user-1");
      return {
        async read() {
          if (!state) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource: structuredClone(state) };
        },
        async replace(value, options) {
          if (!injectedConflict) {
            injectedConflict = true;
            const other = applyOperations(state, secondDevice, [create(1, "task-2")]);
            state = { ...state, ...other, _etag: "2" };
            throw Object.assign(new Error("conflict"), { code: 412 });
          }
          assert.equal(options.accessCondition.condition, state._etag);
          state = { ...structuredClone(value), _etag: String(Number(state._etag) + 1) };
        }
      };
    }
  };
  const store = createTaskStore(container);
  await store.apply("user-1", firstDevice, [create(1)]);
  const result = await store.apply("user-1", firstDevice, [
    { sequence: 2, id: "task-1", type: "update", fields: { completed: true } }
  ]);
  assert.deepEqual(result.tasks.map((item) => item.id).sort(), ["task-1", "task-2"]);
  assert.equal(result.tasks.find((item) => item.id === "task-1").completed, true);

  await store.apply("user-1", firstDevice, [{ sequence: 3, id: "task-1", type: "delete" }]);
  const rejectedUpdate = [{ sequence: 2, id: "task-1", type: "update", fields: { completed: false } }];
  assert.deepEqual((await store.apply("user-1", secondDevice, rejectedUpdate)).conflicts, ["task-1"]);
  assert.deepEqual((await store.apply("user-1", secondDevice, rejectedUpdate)).conflicts, ["task-1"]);
});

test("a device missing after the retention window is asked to rebase its local tasks", async () => {
  const state = {
    tasks: [task],
    sequences: {},
    deleted: [],
    acknowledgements: {},
    deviceLastSeen: {},
    conflictReceipts: {}
  };
  const store = createTaskStore({
    item() {
      return { async read() { return { resource: state }; } };
    }
  });
  const result = await store.apply("user-1", firstDevice, [], { acknowledgedSequence: 20 });
  assert.equal(result.resetRequired, true);
  assert.deepEqual(result.tasks, [task]);
  assert.equal(result.sequence, 0);
});

test("archives old completed tasks into pages and supports restoring or deleting them", async () => {
  const now = Date.UTC(2026, 0, 1);
  const archivedAt = now - 181 * 24 * 60 * 60 * 1000;
  const documents = new Map([["tasks", {
    id: "tasks",
    userId: "user-1",
    tasks: [
      { ...task, id: "old-1", title: "Older task", completed: true, createdAt: archivedAt },
      { ...task, id: "old-2", title: "Another old task", completed: true, createdAt: archivedAt }
    ],
    deleted: [],
    sequences: { [firstDevice]: 1 },
    acknowledgements: { [firstDevice]: 1 },
    deviceLastSeen: { [firstDevice]: now - 1 },
    conflictReceipts: {},
    _etag: "1"
  }]]);
  let etag = 1;
  const container = {
    items: {
      async create(value) {
        documents.set(value.id, { ...structuredClone(value), _etag: String(++etag) });
      },
      async batch(operations) {
        const changes = [];
        for (const operation of operations) {
          const current = documents.get(operation.id || operation.resourceBody.id);
          if (operation.operationType === "Replace" &&
              (!current || operation.ifMatch !== current._etag)) {
            return { statusCode: 412, resource: [{ statusCode: 412 }] };
          }
          if (operation.operationType === "Delete" &&
              (!current || operation.ifMatch !== current._etag)) {
            return { statusCode: 412, resource: [{ statusCode: 412 }] };
          }
          changes.push(operation);
        }
        for (const operation of changes) {
          if (operation.operationType === "Upsert" || operation.operationType === "Create") {
            documents.set(operation.resourceBody.id, { ...structuredClone(operation.resourceBody), _etag: String(++etag) });
          } else if (operation.operationType === "Replace") {
            documents.set(operation.id, { ...structuredClone(operation.resourceBody), _etag: String(++etag) });
          } else if (operation.operationType === "Delete") {
            documents.delete(operation.id);
          }
        }
        return { statusCode: 200, resource: [] };
      },
      query(_query, options) {
        const items = [...documents.values()]
          .filter((item) => item.userId === options.partitionKey && item.kind === "task-archive")
          .sort((a, b) => b.archivedAt - a.archivedAt);
        return { async fetchNext() { return { resources: items.slice(0, options.maxItemCount), continuationToken: null }; } };
      }
    },
    item(id, userId) {
      assert.equal(userId, "user-1");
      return {
        async read() {
          const resource = documents.get(id);
          if (!resource) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource: structuredClone(resource) };
        },
        async replace(value, options) {
          const current = documents.get(id);
          if (!current || options.accessCondition.condition !== current._etag) {
            throw Object.assign(new Error("conflict"), { code: 412 });
          }
          documents.set(id, { ...structuredClone(value), _etag: String(++etag) });
        }
      };
    }
  };
  const store = createTaskStore(container);
  await store.apply("user-1", firstDevice, [], { now, acknowledgedSequence: 1 });
  const page = await store.readArchive("user-1", "");
  assert.deepEqual(page.tasks.map((item) => item.id).sort(), ["old-1", "old-2"]);

  await store.restoreArchived("user-1", "old-1", now + 1);
  assert.equal(documents.has("archive:old-1"), false);
  assert.equal(documents.get("tasks").tasks[0].completed, false);
  assert.equal(documents.get("tasks").tasks[0].completedAt, undefined);

  await store.deleteArchived("user-1", "old-2", now + 2);
  assert.equal(documents.has("archive:old-2"), false);
  assert.deepEqual(documents.get("tasks").deleted, [{ id: "old-2", at: now + 2 }]);
});

test("different users' tasks are stored in separate partitions", async () => {
  const states = new Map();
  const container = {
    items: {
      async create(value) {
        states.set(value.userId, structuredClone(value));
      }
    },
    item(_id, userId) {
      return {
        async read() {
          if (!states.has(userId)) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource: structuredClone(states.get(userId)) };
        }
      };
    }
  };
  const store = createTaskStore(container);
  await store.apply("user-1", firstDevice, [create(1)]);
  assert.equal((await store.read("user-1")).tasks.length, 1);
  assert.deepEqual((await store.read("user-2")).tasks, []);
});

test("optional metadata can be cleared on update without changing other fields", () => {
  const first = applyOperations({}, firstDevice, [{ ...create(1), fields: { ...task, googleEventId: "event" } }]);
  const next = applyOperations(first, firstDevice, [
    { sequence: 2, id: "task-1", type: "update", fields: { googleEventId: null } }
  ]);
  assert.equal(Object.hasOwn(next.tasks[0], "googleEventId"), false);
  assert.equal(next.tasks[0].title, task.title);
  assert.throws(() => applyOperations({}, firstDevice, [
    { ...create(1), fields: { ...task, googleEventId: null } }
  ]), SyncError);
});
