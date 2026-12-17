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

test("backup merge preserves timestamps, existing content and account isolation", async () => {
  const store = createAssistantStore(container());
  const thirdId = "33333333-3333-4333-8333-333333333333";
  await store.apply("one", note);
  await store.applyNotebook("one", { action: "create-notebook", id: firstId, title: "Existing" });
  const backup = {
    items: [{ id: firstId, kind: "note", title: "Do not replace", text: "Other", createdAt: "2020-01-01T00:00:00.000Z" },
      { id: secondId, kind: "material", title: "Saved", text: "Text", createdAt: "2020-01-01T00:00:00.000Z" }],
    notebooks: [{ id: firstId, title: "Do not rename", entries: [
      { id: thirdId, title: "Entry", text: "Answer", sources: [{ title: "Source", text: "Excerpt" }],
        createdAt: "2020-01-02T00:00:00.000Z" }
    ] }]
  };
  assert.deepEqual(await store.mergeBackup("one", backup), { items: 1, notebooks: 0, entries: 1, skipped: 2 });
  const restored = await store.readBackup("one");
  assert.equal(restored.items[0].title, "Note");
  assert.equal(restored.items[1].createdAt, "2020-01-01T00:00:00.000Z");
  assert.equal(restored.notebooks[0].title, "Existing");
  assert.equal(restored.notebooks[0].entries[0].createdAt, "2020-01-02T00:00:00.000Z");
  assert.deepEqual(await store.readBackup("two"), { items: [], notebooks: [] });
  assert.deepEqual(await store.mergeBackup("one", backup), { items: 0, notebooks: 0, entries: 0, skipped: 4 });
});

test("invalid Pal backups do not write partial data", async () => {
  const store = createAssistantStore(container());
  const backup = { items: [{ id: firstId, kind: "note", title: "Valid", text: "Text",
    createdAt: "2020-01-01T00:00:00.000Z" }], notebooks: [
    { id: secondId, title: "Book", entries: [{ id: firstId, title: "Bad", text: "Text",
      sources: [{ title: "Unsafe", url: "javascript:alert(1)" }], createdAt: "2020-01-01T00:00:00.000Z" }] }
  ] };
  await assert.rejects(store.mergeBackup("one", backup), SyncError);
  assert.deepEqual(await store.readBackup("one"), { items: [], notebooks: [] });
});

const { randomUUID } = require("node:crypto");

test("notebook entries keep their origin and reject unknown origins", async () => {
  const store = createAssistantStore(container());
  await store.applyNotebook("one", { action: "create-notebook", id: firstId, title: "Answers" });
  const answer = { action: "add-entry", id: secondId, notebookId: firstId, title: "When?",
    text: "Question: When?\n\nAnswer: Friday", sources: [{ title: "Clinic", text: "Friday at 3pm" }], origin: "pal-answer" };
  await store.applyNotebook("one", answer);
  await store.applyNotebook("one", answer);
  await assert.rejects(store.applyNotebook("one", { ...answer, origin: "note" }), { status: 409 });
  await assert.rejects(store.applyNotebook("one", { ...answer, id: randomUUID(), origin: "history" }), { status: 400 });
  const plain = { action: "add-entry", id: randomUUID(), notebookId: firstId, title: "Plain", text: "Text", sources: [] };
  await store.applyNotebook("one", plain);
  const [{ entries }] = await store.readNotebooks("one");
  assert.equal(entries[0].origin, "pal-answer");
  assert.equal(Object.hasOwn(entries[1], "origin"), false);
});

test("backups carry entry origins and reject unknown ones", async () => {
  const store = createAssistantStore(container());
  const entry = { id: secondId, title: "Entry", text: "Answer", sources: [], origin: "public-answer",
    createdAt: "2020-01-02T00:00:00.000Z" };
  const backup = { items: [], notebooks: [{ id: firstId, title: "Book", entries: [entry] }] };
  await assert.rejects(store.mergeBackup("one", { ...backup, notebooks: [{ ...backup.notebooks[0],
    entries: [{ ...entry, origin: "bogus" }] }] }), { status: 400 });
  assert.deepEqual(await store.mergeBackup("one", backup), { items: 0, notebooks: 1, entries: 1, skipped: 0 });
  assert.equal((await store.readBackup("one")).notebooks[0].entries[0].origin, "public-answer");
});

function historyRecord(overrides = {}) {
  return { action: "add", id: randomUUID(), kind: "private", question: "When is the dentist?",
    answer: "Friday", sources: [{ title: "Clinic", text: "Friday at 3pm" }], ...overrides };
}

test("history keeps the newest 50 records, retries safely and stays out of backups", async () => {
  const store = createAssistantStore(container());
  const ids = [];
  for (let index = 0; index < 55; index += 1) {
    const record = historyRecord({ question: `Question ${index}` });
    ids.push(record.id);
    await store.applyHistory("one", record);
  }
  let history = await store.readHistory("one");
  assert.equal(history.length, 50);
  assert.equal(history[0].question, "Question 54");
  assert.equal(history.at(-1).question, "Question 5");
  assert.ok(Number.isFinite(Date.parse(history[0].createdAt)));
  const retry = historyRecord({ id: ids.at(-1), question: "Question 54" });
  await store.applyHistory("one", retry);
  await assert.rejects(store.applyHistory("one", { ...retry, answer: "Different" }), { status: 409 });
  assert.equal((await store.readHistory("one")).length, 50);
  assert.deepEqual(Object.keys(await store.readBackup("one")).sort(), ["items", "notebooks"]);
  await store.applyHistory("one", { action: "delete", id: ids.at(-1) });
  history = await store.readHistory("one");
  assert.equal(history.length, 49);
  assert.equal(history[0].question, "Question 53");
  assert.deepEqual(await store.readHistory("two"), []);
  await store.applyHistory("one", { action: "clear" });
  assert.deepEqual(await store.readHistory("one"), []);
});

test("history validation rejects malformed records", async () => {
  const store = createAssistantStore(container());
  for (const invalid of [
    historyRecord({ kind: "chat" }),
    historyRecord({ question: "" }),
    historyRecord({ answer: "x".repeat(20_001) }),
    historyRecord({ extra: true }),
    historyRecord({ id: "not-a-uuid" }),
    historyRecord({ sources: [{ title: "Unsafe", url: "javascript:alert(1)" }] }),
    { action: "clear", id: firstId },
    { action: "replace" }
  ]) {
    await assert.rejects(store.applyHistory("one", invalid), { status: 400 });
  }
});

test("history gives up its oldest records when storage is full, and other writes never evict it", async () => {
  const store = createAssistantStore(container());
  for (let index = 0; index < 8; index += 1) {
    await store.apply("one", { action: "add", id: randomUUID(), kind: "material", title: `Big ${index}`, text: "m".repeat(99_000) });
  }
  for (let index = 0; index < 10; index += 1) {
    await store.applyHistory("one", historyRecord({ question: `Q${index}`, answer: "a".repeat(19_000) }));
  }
  const history = await store.readHistory("one");
  assert.ok(history.length < 10 && history.length > 0, `history trimmed to ${history.length}`);
  assert.equal(history[0].question, "Q9");
  await assert.rejects(
    store.apply("one", { action: "add", id: randomUUID(), kind: "material", title: "Too big", text: "m".repeat(99_000) }),
    { status: 413 }
  );
  assert.deepEqual((await store.readHistory("one")).map((record) => record.question),
    history.map((record) => record.question));
});

async function notebookWithEntry(store, entry = {}) {
  await store.applyNotebook("one", { action: "create-notebook", id: firstId, title: "Notes" });
  await store.applyNotebook("one", { action: "add-entry", id: secondId, notebookId: firstId, title: "Draft",
    text: "First version", sources: [{ title: "Clinic", text: "Friday" }], origin: "pal-answer", ...entry });
  return (await store.readNotebooks("one"))[0].entries[0];
}

function edit(base, fields = {}) {
  return { action: "update-entry", id: secondId, notebookId: firstId, title: "Edited", text: "Second version",
    baseUpdatedAt: base, ...fields };
}

test("notebook entries can be edited from the version they started with", async () => {
  const store = createAssistantStore(container());
  const original = await notebookWithEntry(store);
  assert.equal(original.updatedAt, original.createdAt);
  await store.applyNotebook("one", edit(original.updatedAt));
  const [edited] = (await store.readNotebooks("one"))[0].entries;
  assert.deepEqual({ title: edited.title, text: edited.text }, { title: "Edited", text: "Second version" });
  assert.ok(Date.parse(edited.updatedAt) > Date.parse(original.updatedAt));
  assert.deepEqual({ createdAt: edited.createdAt, origin: edited.origin, sources: edited.sources },
    { createdAt: original.createdAt, origin: original.origin, sources: original.sources });

  await store.applyNotebook("one", edit(original.updatedAt));
  assert.equal((await store.readNotebooks("one"))[0].entries[0].updatedAt, edited.updatedAt, "a retried edit is a no-op");
  await assert.rejects(store.applyNotebook("one", edit(original.updatedAt, { text: "Stale device" })),
    { status: 409, reason: "entry-conflict" });
  assert.equal((await store.readNotebooks("one"))[0].entries[0].text, "Second version");

  const restored = await store.readBackup("one");
  assert.equal(restored.notebooks[0].entries[0].updatedAt, edited.updatedAt);
  await store.mergeBackup("two", restored);
  assert.equal((await store.readNotebooks("two"))[0].entries[0].updatedAt, edited.updatedAt);

  await store.applyNotebook("one", { action: "delete-entry", id: secondId, notebookId: firstId });
  await assert.rejects(store.applyNotebook("one", edit(edited.updatedAt, { text: "Third" })),
    { status: 404, reason: "entry-deleted" });
});

test("entries saved before edits existed are edited from their creation time", async () => {
  const store = createAssistantStore(container());
  const createdAt = "2020-01-02T00:00:00.000Z";
  await store.mergeBackup("one", { items: [], notebooks: [{ id: firstId, title: "Old", entries: [
    { id: secondId, title: "Old note", text: "Old text", sources: [], createdAt }
  ] }] });
  await assert.rejects(store.applyNotebook("one", edit("2020-01-01T00:00:00.000Z")), { status: 409 });
  await store.applyNotebook("one", edit(createdAt));
  const [entry] = (await store.readNotebooks("one"))[0].entries;
  assert.equal(entry.text, "Second version");
  assert.equal(Object.hasOwn(entry, "origin"), false);
});

test("edits in the same millisecond still move the version forward", async () => {
  const store = createAssistantStore(container());
  const original = await notebookWithEntry(store);
  const realNow = Date.now;
  Date.now = () => Date.parse(original.createdAt);
  try {
    await store.applyNotebook("one", edit(original.updatedAt));
    const first = (await store.readNotebooks("one"))[0].entries[0].updatedAt;
    await store.applyNotebook("one", edit(first, { text: "Third version" }));
    const second = (await store.readNotebooks("one"))[0].entries[0].updatedAt;
    assert.ok(original.updatedAt < first && first < second, `${original.updatedAt} < ${first} < ${second}`);
    await assert.rejects(store.applyNotebook("one", edit(first, { text: "Stale" })), { status: 409 });
  } finally {
    Date.now = realNow;
  }
});

test("notebook edits reject malformed requests and leave sources read-only", async () => {
  const store = createAssistantStore(container());
  const original = await notebookWithEntry(store);
  const { baseUpdatedAt: _base, ...withoutBase } = edit(original.updatedAt);
  for (const invalid of [
    withoutBase,
    edit("yesterday"),
    edit(original.updatedAt, { text: "" }),
    edit(original.updatedAt, { title: "" }),
    edit(original.updatedAt, { text: "x".repeat(100_001) }),
    edit(original.updatedAt, { sources: [] }),
    edit(original.updatedAt, { origin: "note" }),
    edit(original.updatedAt, { notebookId: "not-a-uuid" })
  ]) {
    await assert.rejects(store.applyNotebook("one", invalid), { status: 400 });
  }
  await assert.rejects(store.applyNotebook("one", edit(original.updatedAt, { notebookId: randomUUID() })), { status: 404 });
});

test("two devices editing the same version at once: one saves, the other gets a conflict", async () => {
  const store = createAssistantStore(container());
  const original = await notebookWithEntry(store);
  const results = await Promise.allSettled([
    store.applyNotebook("one", edit(original.updatedAt, { text: "Phone" })),
    store.applyNotebook("one", edit(original.updatedAt, { text: "Laptop" }))
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  const rejected = results.find((result) => result.status === "rejected").reason;
  assert.equal(rejected.reason, "entry-conflict");
  const winner = results.findIndex((result) => result.status === "fulfilled") === 0 ? "Phone" : "Laptop";
  assert.equal((await store.readNotebooks("one"))[0].entries[0].text, winner);
});
