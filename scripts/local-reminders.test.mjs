import assert from "node:assert/strict";
import test from "node:test";
import { scheduleLocalReminders } from "../local-reminders.mjs";

test("schedules future unfinished tasks and cancels stale ADOS reminders only", async () => {
  const calls = [];
  const plugin = {
    getPending: async () => ({ notifications: [
      { id: 8, extra: { kind: "ados-task-reminder" } },
      { id: 9, extra: { kind: "other" } }
    ] }),
    schedule: async (value) => calls.push(["schedule", value.notifications]),
    cancel: async (value) => calls.push(["cancel", value.notifications])
  };
  const tasks = [
    { id: "future", title: "Task", dueAt: "2030-01-02T10:00:00.000Z", completed: false },
    { id: "done", title: "Done", dueAt: "2030-01-02T10:00:00.000Z", completed: true },
    { id: "past", title: "Past", dueAt: "2020-01-02T10:00:00.000Z", completed: false }
  ];
  assert.equal(await scheduleLocalReminders(plugin, tasks, Date.parse("2030-01-01T00:00:00Z")), 1);
  assert.equal(calls[0][1][0].extra.taskId, "future");
  assert.equal(calls[0][1][0].largeIcon, "ados_notification");
  assert.deepEqual(calls[1], ["cancel", [{ id: 8 }]]);
});

test("does not cancel existing reminders when scheduling fails", async () => {
  let canceled = false;
  const plugin = {
    getPending: async () => ({ notifications: [{ id: 8, extra: { kind: "ados-task-reminder" } }] }),
    schedule: async () => { throw new Error("scheduling failed"); },
    cancel: async () => { canceled = true; }
  };
  await assert.rejects(scheduleLocalReminders(plugin, [
    { id: "future", title: "Task", dueAt: "2030-01-02T10:00:00.000Z", completed: false }
  ], Date.parse("2030-01-01T00:00:00Z")));
  assert.equal(canceled, false);
});
