"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createAssistantStore } = require("../src/assistant-store");
const { SyncError } = require("../src/task-state");

const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const note = { action: "add", id: firstId, kind: "note", title: "Note", text: "Remember this" };

function container() {
  const documents = new Map();
  return {
    items: {
      async create(value) {
        if (documents.has(value.userId)) throw Object.assign(new Error("conflict"), { code: 409 });
        documents.set(value.userId, { ...structuredClone(value), _etag: "1" });
      }
    },
    item(_id, userId) {
      return {
        async read() {
          if (!documents.has(userId)) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource: structuredClone(documents.get(userId)) };
        },
        async replace(value, options) {
          const current = documents.get(userId);
          if (current._etag !== options.accessCondition.condition) {
            throw Object.assign(new Error("conflict"), { code: 412 });
          }
          documents.set(userId, { ...structuredClone(value), _etag: String(Number(current._etag) + 1) });
        }
      };
    }
  };
}

test("stores private items separately per account and handles retries", async () => {
  const store = createAssistantStore(container());
  await store.apply("one", note);
  await store.apply("one", note);
  assert.equal((await store.read("one")).length, 1);
  assert.deepEqual(await store.read("two"), []);
  await assert.rejects(store.apply("one", { ...note, text: "Different" }), { status: 409 });
  await store.apply("two", { ...note, id: secondId });
  await store.apply("one", { action: "delete", id: firstId });
  assert.deepEqual(await store.read("one"), []);
  assert.equal((await store.read("two")).length, 1);
});

test("simultaneous writes merge without replacing one another", async () => {
  const store = createAssistantStore(container());
  await Promise.all([
    store.apply("one", note),
    store.apply("one", { ...note, id: secondId, title: "Material", kind: "material" })
  ]);
  assert.equal((await store.read("one")).length, 2);
});

test("rejects malformed, oversized, and extra fields", async () => {
  const store = createAssistantStore(container());
  for (const operation of [
    { ...note, id: "bad" },
    { ...note, kind: "other" },
    { ...note, text: "x".repeat(100_001) },
    { ...note, extra: true },
    { action: "delete", id: firstId, text: "extra" }
  ]) {
    await assert.rejects(store.apply("one", operation), SyncError);
  }
});

test("notebooks preserve legacy materials, sources and account isolation", async () => {
  const store = createAssistantStore(container());
  const notebook = { action: "create-notebook", id: firstId, title: "Research" };
  const entry = {
    action: "add-entry", id: secondId, notebookId: firstId, title: "Question",
    text: "Question and answer", sources: [{ title: "Reference", url: "https://example.org/" }]
  };
  await Promise.all([store.apply("one", note), store.applyNotebook("one", notebook)]);
  await store.applyNotebook("one", entry);
  await store.applyNotebook("one", entry);
  assert.equal((await store.read("one")).length, 1);
  const saved = await store.readNotebooks("one");
  assert.equal(saved[0].entries.length, 1);
  assert.deepEqual(saved[0].entries[0].sources, entry.sources);
  assert.deepEqual(await store.readNotebooks("two"), []);
  await store.apply("one", { action: "delete", id: firstId });
  assert.equal((await store.readNotebooks("one"))[0].entries.length, 1);
  await assert.rejects(store.applyNotebook("one", { action: "delete-notebook", id: firstId }), { status: 409 });
  await store.applyNotebook("one", { action: "rename-notebook", id: firstId, title: "Renamed" });
  assert.equal((await store.readNotebooks("one"))[0].title, "Renamed");
  await store.applyNotebook("one", { action: "delete-entry", id: secondId, notebookId: firstId });
  await store.applyNotebook("one", { action: "delete-notebook", id: firstId });
  assert.deepEqual(await store.readNotebooks("one"), []);
});

test("notebook validation rejects unsafe sources and missing or oversized content", async () => {
  const store = createAssistantStore(container());
  await store.applyNotebook("one", { action: "create-notebook", id: firstId, title: "Notes" });
  const entry = { action: "add-entry", id: secondId, notebookId: firstId, title: "Note", text: "Text", sources: [] };
  for (const invalid of [
    { ...entry, extra: true },
    { action: "__proto__", id: firstId },
    { ...entry, text: "" },
    { ...entry, text: "x".repeat(100_001) },
    { ...entry, sources: [{ title: "Unsafe", url: "javascript:alert(1)" }] },
    { ...entry, sources: [{ title: "Unsafe", url: "https://user:password@example.org/" }] },
    { ...entry, notebookId: secondId }
  ]) {
    await assert.rejects(store.applyNotebook("one", invalid), SyncError);
  }
});

test("concurrent notebook entries are retained after a write conflict", async () => {
  const store = createAssistantStore(container());
  const thirdId = "33333333-3333-4333-8333-333333333333";
  await store.applyNotebook("one", { action: "create-notebook", id: firstId, title: "Notes" });
  const entry = { action: "add-entry", id: secondId, notebookId: firstId, title: "First", text: "One", sources: [] };
  await Promise.all([
    store.applyNotebook("one", entry),
    store.applyNotebook("one", { ...entry, id: thirdId, title: "Second", text: "Two" })
  ]);
  assert.deepEqual((await store.readNotebooks("one"))[0].entries.map((item) => item.title).sort(), ["First", "Second"]);
});
