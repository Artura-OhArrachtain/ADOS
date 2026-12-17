"use strict";
// Repros for the ADOS review. Runs the real source files, no edits to the repo.
// Fixed findings move to regression tests: Google time zones and the sync window are now in
// scripts/google-calendar.test.cjs.
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const test = require("node:test");

const ADOS = process.env.ADOS_DIR;
const req = createRequire(join(ADOS, "package.json"));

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
