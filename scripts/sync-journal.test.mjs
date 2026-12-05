import assert from "node:assert/strict";
import test from "node:test";
import { applyPending, captureChanges, mergeInitialTasks, recoverConflicts } from "../sync-journal.mjs";

const task = (id, changes = {}) => ({
  id, title: id, date: "", time: "", category: "Personal", completed: false, createdAt: 1, ...changes
});

test("records offline edits in order and merges independent remote changes", () => {
  let state = { sequence: 0, operations: [], snapshot: [task("a")] };
  state = captureChanges(state, [task("a", { completed: true }), task("b")]);
  state = captureChanges(state, [task("a", { completed: true, title: "edited" })]);
  assert.deepEqual(state.operations.map(({ sequence, type }) => [sequence, type]), [
    [1, "update"], [2, "create"], [3, "delete"], [4, "update"]
  ]);
  const result = applyPending([task("a", { date: "2030-01-02" })], state.operations);
  assert.equal(result[0].date, "2030-01-02");
  assert.equal(result[0].completed, true);
  assert.equal(result[0].title, "edited");
  assert.equal(result.length, 1);
});

test("preserves remote tasks when initially merging a device's local tasks", () => {
  assert.deepEqual(mergeInitialTasks([task("remote")], [task("local")]).map(({ id }) => id), ["remote", "local"]);
  assert.deepEqual(mergeInitialTasks([task("a")], [task("a")]), [task("a")]);
  const merged = mergeInitialTasks([task("a", { title: "remote" })], [
    task("a", { title: "local", googleEventId: "event" })
  ], () => "copy");
  assert.deepEqual(merged.map(({ id, title }) => ({ id, title })), [
    { id: "a", title: "remote" }, { id: "copy", title: "local" }
  ]);
  assert.equal(merged[1].googleEventId, undefined);
});

test("retains a conflict instead of resurrecting a remotely deleted task", () => {
  const state = captureChanges({ sequence: 0, operations: [], snapshot: [task("a")] }, [task("a", { completed: true })]);
  assert.throws(() => applyPending([], state.operations), /deleted on another device/);
});

test("records optional metadata removal without losing other fields", () => {
  const state = captureChanges({
    sequence: 0, operations: [], snapshot: [task("a", { googleEventId: "event" })]
  }, [task("a")]);
  assert.equal(state.operations[0].fields.googleEventId, null);
  assert.equal(state.operations[0].base.googleEventId, "event");
  assert.deepEqual(applyPending([task("a", { googleEventId: "event" })], state.operations), [task("a")]);
});

test("captures the previous values needed to detect concurrent updates and deletions", () => {
  let state = captureChanges({ sequence: 0, operations: [], snapshot: [task("a")] }, [task("a", { title: "changed" })]);
  state = captureChanges(state, []);
  assert.deepEqual(state.operations[0].base, { title: "a" });
  assert.equal(state.operations[1].base.title, "changed");
  assert.equal(state.operations[1].base.completed, false);
});

test("recovery keeps remote tasks and copies conflicted local versions", () => {
  const remote = [task("a", { title: "remote" }), task("b")];
  const local = [task("a", { title: "local", googleEventId: "event" }), task("b", { completed: true }), task("c")];
  const operations = [
    { sequence: 2, id: "b", type: "update", fields: { completed: true } },
    { sequence: 3, id: "c", type: "update", fields: { title: "local" } }
  ];
  let next = 0;
  const result = recoverConflicts(remote, local, operations, ["a"], () => `copy-${++next}`);
  assert.deepEqual(result.map(({ id, title, completed }) => ({ id, title, completed })), [
    { id: "a", title: "remote", completed: false },
    { id: "b", title: "b", completed: true },
    { id: "copy-1", title: "local", completed: false },
    { id: "copy-2", title: "c", completed: false }
  ]);
  assert.equal(result[2].googleEventId, undefined);
});
