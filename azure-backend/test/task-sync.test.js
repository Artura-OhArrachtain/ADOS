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
