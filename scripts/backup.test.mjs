import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

const compiled = buildSync({
  entryPoints: [new URL("../src/backup.ts", import.meta.url).pathname],
  bundle: true, format: "esm", platform: "node", write: false
}).outputFiles[0].text;
const { mergeTasks, parseBackup } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

const task = {
  id: "task-1", title: "Task", date: "", time: "", category: "Personal", completed: true, createdAt: 1
};
const backup = { format: "ados-backup", version: 1, tasks: [task], pal: { items: [], notebooks: [] } };

test("backup preserves completed and undated tasks and keeps existing IDs", () => {
  const parsed = parseBackup(JSON.stringify(backup));
  assert.deepEqual(parsed.tasks, [task]);
  const existing = { ...task, title: "Existing" };
  assert.deepEqual(mergeTasks([existing], parsed.tasks), { tasks: [existing], imported: 0, skipped: 1 });
});

test("backup rejects invalid JSON, versions, duplicate IDs and invalid task fields", () => {
  for (const text of [
    "{",
    JSON.stringify({ ...backup, version: 2 }),
    JSON.stringify({ ...backup, tasks: [task, task] }),
    JSON.stringify({ ...backup, tasks: [{ ...task, date: "2026-02-31" }] }),
    JSON.stringify({ ...backup, tasks: [{ ...task, completedAt: "yesterday" }] }),
    JSON.stringify({ ...backup, tasks: [{ ...task, repeatType: "yearly" }] }),
    JSON.stringify({ ...backup, tasks: [{ ...task, repeatUntil: "2026-02-31" }] }),
    JSON.stringify({ ...backup, tasks: [{ ...task, extra: true }] }),
    JSON.stringify({ ...backup, pal: { items: [] } })
  ]) {
    assert.throws(() => parseBackup(text));
  }
});
