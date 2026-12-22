import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../assistant.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");

function createPal({ beforeFetch, onWorkerMessage, books: initialBooks, items: initialItems, historyAvailable = true, confirmWeb = true } = {}) {
  class Element {
    constructor(select = false) {
      this.select = select;
      this.children = [];
      this.listeners = {};
      this.textContent = "";
      this.style = {};
      this.attributes = {};
      const classes = new Set();
      this.classList = {
        toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); }
      };
      this._value = "";
    }
    get value() { return this._value; }
    set value(value) {
      this._value = this.select && !this.children.some((child) => child.value === value) ? "" : value;
    }
    append(...children) {
      this.children.push(...children);
      if (this.select && children.length && this.children.length === children.length) this._value = children[0].value;
    }
    replaceChildren(...children) {
      this.children = [];
      this._value = "";
      this.append(...children);
    }
    cloneNode() {
      const copy = new Element();
      copy.value = this.value;
      copy.textContent = this.textContent;
      return copy;
    }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    setAttribute(name, value) { this.attributes[name] = value; }
  }
  const elements = new Map();
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new Element(selector.endsWith("notebook-select")));
      return elements.get(selector);
    },
    createElement() { return new Element(); }
  };
  const books = initialBooks || [
    { id: "one", title: "First", entries: [] },
    { id: "two", title: "Second", entries: [] }
  ];
  const items = initialItems || [{ title: "Source note", kind: "note", text: "Useful synthetic information" }];
  const history = [];
  let nextId = 0;
  const requests = [];
  const workerRequests = [];
  const listeners = {};
  let account = "account";
  const context = vm.createContext({
    document,
    window: {
      ADOSAzureSync: { accountId: () => account, accessToken: async () => "token" },
      addEventListener(type, handler) { (listeners[type] ||= []).push(handler); }
    },
    pdfjs: { GlobalWorkerOptions: {} },
    Worker: class {
      addEventListener(type, handler) { if (type === "message") this.onmessage = handler; }
      postMessage(message) {
        workerRequests.push(message);
        if (onWorkerMessage) onWorkerMessage(message, (data) => this.onmessage({ data }));
        else this.onmessage({ data: { id: message.id, text: "Transcribed text", answer: "Local answer", index: 0 } });
      }
    },
    URL, TextEncoder, console, confirm: (message) => typeof confirmWeb === "function" ? confirmWeb(message) : confirmWeb,
    crypto: { randomUUID: () => `entry-id-${++nextId}` },
    fetch: async (url, options) => {
      const operation = options.body && JSON.parse(options.body);
      requests.push({ url, operation });
      const readItems = !operation && url.endsWith("/assistant") ? structuredClone(items) : null;
      if (beforeFetch) await beforeFetch({ url, operation });
      if (url.endsWith("/history")) {
        if (!historyAvailable) return { ok: false, status: 404, json: async () => { throw new SyntaxError("empty"); } };
        if (operation?.action === "add") {
          const { action: _action, ...record } = operation;
          history.unshift(record);
        }
        if (operation?.action === "delete") history.splice(history.findIndex((record) => record.id === operation.id), 1);
        if (operation?.action === "clear") history.splice(0);
        return { ok: true, json: async () => ({ history: structuredClone(history) }) };
      }
      if (operation?.action === "add-entry") {
        books.find((book) => book.id === operation.notebookId).entries.push({
          id: operation.id, title: operation.title, text: operation.text, sources: operation.sources,
          ...(operation.origin ? { origin: operation.origin } : {}),
          createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
        });
      }
      if (operation?.action === "delete-entry") {
        const entries = books.find((book) => book.id === operation.notebookId).entries;
        const index = entries.findIndex((entry) => entry.id === operation.id);
        if (index >= 0) entries.splice(index, 1);
      }
      if (operation?.action === "update-entry") {
        const entry = books.find((book) => book.id === operation.notebookId)?.entries.find((item) => item.id === operation.id);
        const fail = (status, error, reason) => ({ ok: false, status, json: async () => ({ error, reason }) });
        if (!entry) return fail(404, "This note was deleted on another device.", "entry-deleted");
        if (operation.baseUpdatedAt !== (entry.updatedAt || entry.createdAt)) {
          return fail(409, "This note was changed on another device.", "entry-conflict");
        }
        Object.assign(entry, { title: operation.title, text: operation.text,
          updatedAt: new Date(Date.parse(operation.baseUpdatedAt) + 1000).toISOString() });
      }
      if (operation?.action === "add") items.push({ ...operation });
      if (operation?.action === "delete") items.splice(items.findIndex((item) => item.id === operation.id), 1);
      return { ok: true, json: async () => {
        if (url.endsWith("/notebooks")) return { notebooks: structuredClone(books) };
        if (url.endsWith("/public-search")) return { answer: "Public answer", sources: [{ title: "Public source", url: "https://example.com/" }] };
        return { items: readItems || structuredClone(items) };
      } };
    }
  });
  vm.runInContext(source, context);
  return { context, elements, books, items, history, requests, workerRequests, listeners, setAccount(value) { account = value; } };
}

function addRecordingMocks(pal) {
  let active;
  const track = { stopped: false, stop() { this.stopped = true; } };
  pal.context.navigator = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } };
  pal.context.Blob = Blob;
  pal.context.setInterval = () => 1;
  pal.context.clearInterval = () => {};
  pal.context.MediaRecorder = class {
    constructor() { active = this; this.state = "inactive"; this.listeners = {}; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.listeners.dataavailable({ data: new Blob(["synthetic"]) });
      this.stopped = this.listeners.stop();
    }
  };
  pal.context.AudioContext = class {
    async decodeAudioData() { return { duration: 1 }; }
    async close() {}
  };
  pal.context.OfflineAudioContext = class {
    constructor() { this.destination = {}; }
    createBufferSource() { return { connect() {}, start() {} }; }
    async startRendering() { return { getChannelData: () => new Float32Array(16000) }; }
  };
  return { track, active: () => active };
}

test("recording transcribes the selected language locally and preserves an existing draft", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const recording = addRecordingMocks(pal);
  pal.elements.get("#assistant-note").value = "Draft";
  pal.elements.get("#assistant-voice-language").value = "fr";
  await pal.elements.get("#assistant-record").listeners.click();
  assert.match(pal.elements.get("#assistant-record-progress").textContent, /0:00/);
  await pal.elements.get("#assistant-record").listeners.click();
  await recording.active().stopped;
  assert.equal(recording.track.stopped, true);
  assert.equal(pal.workerRequests.at(-1).language, "fr");
  assert.equal(pal.elements.get("#assistant-note").value, "Draft\nTranscribed text");
});

test("an account change during transcription cannot append audio to another account's draft", async () => {
  let reply;
  let request;
  const pal = createPal({ onWorkerMessage(message, respond) { request = message; reply = respond; } });
  await new Promise(setImmediate);
  const recording = addRecordingMocks(pal);
  await pal.elements.get("#assistant-record").listeners.click();
  await pal.elements.get("#assistant-record").listeners.click();
  await new Promise(setImmediate);
  pal.setAccount("another-account");
  await vm.runInContext("refreshAccount()", pal.context);
  reply({ id: request.id, text: "Transcribed text" });
  await recording.active().stopped;
  assert.equal(pal.elements.get("#assistant-note").value, "");
  assert.equal(recording.track.stopped, true);
});

test("refreshing after a backup import preserves unsaved drafts", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  pal.elements.get("#assistant-note").value = "Draft text";
  pal.books.push({ id: "imported", title: "Imported", entries: [] });
  pal.listeners["ados:pal-backup-imported"][0]();
  await new Promise(setImmediate);
  assert.equal(pal.elements.get("#assistant-note").value, "Draft text");
  assert.equal(pal.elements.get("#pal-notebook-select").children.length, 3);
});

test("overlapping source refresh and save retain the newly saved item", async () => {
  let releaseRead;
  let readStarted;
  let holdRead = false;
  const started = new Promise((resolve) => { readStarted = resolve; });
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const pal = createPal({ beforeFetch: async ({ url, operation }) => {
    if (holdRead && !operation && url.endsWith("/assistant")) {
      readStarted();
      await gate;
    }
  } });
  await new Promise(setImmediate);
  holdRead = true;
  const loading = vm.runInContext("request()", pal.context);
  await started;
  const saving = vm.runInContext('save("note", "New note", "Synthetic text")', pal.context);
  await new Promise(setImmediate);
  assert.equal(pal.requests.some((request) => request.operation?.action === "add"), false);
  releaseRead();
  await Promise.all([loading, saving]);
  assert.equal(pal.elements.get("#assistant-items").children.length, 2);
});

test("a stale source response is rejected after switching away and back", async () => {
  let releaseRead;
  let readStarted;
  let holdRead = false;
  const started = new Promise((resolve) => { readStarted = resolve; });
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const pal = createPal({ beforeFetch: async ({ url, operation }) => {
    if (holdRead && !operation && url.endsWith("/assistant")) {
      readStarted();
      await gate;
    }
  } });
  await new Promise(setImmediate);
  holdRead = true;
  const stale = vm.runInContext("request()", pal.context);
  const rejected = assert.rejects(stale, /account changed/);
  await started;
  pal.setAccount("another-account");
  const switchingAway = vm.runInContext("refreshAccount()", pal.context);
  pal.setAccount("account");
  const switchingBack = vm.runInContext("refreshAccount()", pal.context);
  releaseRead();
  await Promise.all([rejected, switchingAway, switchingBack]);
  assert.equal(pal.elements.get("#assistant-items").children.length, 1);
});

test("editing a note while it saves does not discard the newer draft", async () => {
  let releaseSave;
  let saveStarted;
  const started = new Promise((resolve) => { saveStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSave = resolve; });
  const pal = createPal({ beforeFetch: async ({ operation }) => {
    if (operation?.action === "add") {
      saveStarted();
      await gate;
    }
  } });
  await new Promise(setImmediate);
  const note = pal.elements.get("#assistant-note");
  note.value = "Original note";
  const saving = pal.elements.get("#assistant-save-note").listeners.click();
  await started;
  note.value = "A newer draft";
  releaseSave();
  await saving;
  assert.equal(note.value, "A newer draft");
});

test("editing a notebook draft while it saves keeps the new draft", async () => {
  let releaseSave;
  let saveStarted;
  const started = new Promise((resolve) => { saveStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSave = resolve; });
  const pal = createPal({ beforeFetch: async ({ operation }) => {
    if (operation?.action === "add-entry") {
      saveStarted();
      await gate;
    }
  } });
  await new Promise(setImmediate);
  const title = pal.elements.get("#pal-entry-title");
  const text = pal.elements.get("#pal-entry-text");
  title.value = "Original title";
  text.value = "Original text";
  const saving = pal.elements.get("#pal-save-entry").listeners.click();
  await started;
  text.value = "A newer draft";
  releaseSave();
  await saving;
  assert.equal(title.value, "Original title");
  assert.equal(text.value, "A newer draft");
});

test("editing a notebook name while it is being created keeps the new draft", async () => {
  let releaseSave;
  let saveStarted;
  const started = new Promise((resolve) => { saveStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSave = resolve; });
  const pal = createPal({ beforeFetch: async ({ operation }) => {
    if (operation?.action === "create-notebook") {
      saveStarted();
      await gate;
    }
  } });
  await new Promise(setImmediate);
  const name = pal.elements.get("#pal-notebook-name");
  name.value = "Original notebook";
  const saving = pal.elements.get("#pal-create-notebook").listeners.click();
  await started;
  name.value = "Next notebook";
  releaseSave();
  await saving;
  assert.equal(name.value, "Next notebook");
});

test("notebook selection stays synchronized between Pal and Pal's Notes", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const notesSelect = pal.elements.get("#pal-notebook-select");
  const answerSelect = pal.elements.get("#assistant-notebook-select");
  const noteSelect = pal.elements.get("#assistant-note-notebook-select");
  answerSelect.value = "two";
  answerSelect.listeners.change();
  assert.equal(notesSelect.value, "two");
  assert.equal(noteSelect.value, "two");
  await vm.runInContext('saveNotebookEntry("Question", "Answer", [])', pal.context);
  assert.equal(pal.requests.at(-1).operation.notebookId, "two");
  notesSelect.value = "one";
  notesSelect.listeners.change();
  assert.equal(answerSelect.value, "one");
});

test("notes and both answer types save to the selected notebook with their sources", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const select = pal.elements.get("#assistant-note-notebook-select");
  select.value = "two";
  select.listeners.change();
  const note = pal.elements.get("#assistant-note");
  note.value = "A synthetic voice note";
  await pal.elements.get("#assistant-save-note-notebook").listeners.click();
  assert.equal(note.value, "A synthetic voice note");
  assert.equal(pal.requests.at(-1).operation.notebookId, "two");
  assert.equal(pal.requests.at(-1).operation.text, note.value);

  pal.elements.get("#assistant-question").value = "Useful information?";
  await pal.elements.get("#assistant-ask").listeners.click();
  const answerSelect = pal.elements.get("#assistant-notebook-select");
  answerSelect.value = "one";
  answerSelect.listeners.change();
  await pal.elements.get("#assistant-save-answer-notebook").listeners.click();
  let operation = pal.requests.at(-1).operation;
  assert.equal(operation.notebookId, "one");
  assert.match(operation.text, /Local answer/);
  assert.equal(operation.sources[0].title, "Source note");

  await ask(pal, "Public question");
  answerSelect.value = "two";
  answerSelect.listeners.change();
  await pal.elements.get("#assistant-save-answer-notebook").listeners.click();
  operation = pal.requests.at(-1).operation;
  assert.equal(operation.notebookId, "two");
  assert.match(operation.text, /Public answer/);
  assert.equal(operation.sources[0].url, "https://example.com/");
});

test("answers cannot be saved before generation or after changing accounts", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const button = pal.elements.get("#assistant-save-answer-notebook");
  const before = pal.requests.length;
  await button.listeners.click();
  assert.equal(pal.requests.length, before);
  assert.match(pal.elements.get("#assistant-status").textContent, /Generate an answer/);
  await ask(pal, "Public question");
  pal.setAccount("another-account");
  await vm.runInContext("refreshAccount()", pal.context);
  const after = pal.requests.length;
  await button.listeners.click();
  assert.equal(pal.requests.length, after);
  assert.match(pal.elements.get("#assistant-status").textContent, /Generate an answer/);
});

test("opening Pal's Notes refreshes notebooks and shows status in both views", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  pal.books[0].title = "Updated elsewhere";
  pal.elements.get('[data-view="pal-notes"]').listeners.click();
  await new Promise(setImmediate);
  assert.equal(pal.elements.get("#pal-notebook-select").children[0].textContent, "Updated elsewhere");
  assert.equal(pal.elements.get("#pal-notes-status").textContent, pal.elements.get("#assistant-status").textContent);
});

test("materials section inside Pal refreshes source notes and reports upload status", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  pal.items.push({ id: "existing", kind: "material", title: "Synced material", text: "Synthetic content" });
  pal.elements.get("#pal-show-materials").listeners.click();
  await new Promise(setImmediate);
  assert.equal(pal.elements.get("#pal-helper-panel").classList.contains("hidden"), true);
  assert.equal(pal.elements.get("#pal-materials-panel").classList.contains("hidden"), false);
  assert.equal(pal.elements.get("#pal-show-materials").attributes["aria-pressed"], "true");
  assert.equal(pal.elements.get("#assistant-items").children.length, 2);

  const upload = pal.elements.get("#assistant-file");
  upload.files = [{ name: "test.txt", size: 12, text: async () => "Upload text" }];
  await upload.listeners.change();
  assert.equal(pal.requests.at(-1).operation.kind, "material");
  assert.equal(pal.requests.at(-1).operation.text, "Upload text");
  assert.equal(pal.elements.get("#assistant-items").children.length, 3);
  assert.match(pal.elements.get("#assistant-status").textContent, /Saved and synced/);
  pal.elements.get("#pal-show-helper").listeners.click();
  assert.equal(pal.elements.get("#pal-helper-panel").classList.contains("hidden"), false);
  assert.equal(pal.elements.get("#pal-materials-panel").classList.contains("hidden"), true);
  assert.equal(pal.elements.get("#pal-show-helper").attributes["aria-pressed"], "true");
});

const dentistNote = { title: "Health notes", kind: "note",
  text: "Reminder from the clinic: the dentist appointment is on Friday at 3pm. Bring the insurance card." };
const groceryNote = { title: "Groceries", kind: "note", text: "Groceries I need this week: milk, eggs, bread, rice." };

function ask(pal, question, selector = "#assistant-ask") {
  pal.elements.get("#assistant-question").value = question;
  return pal.elements.get(selector).listeners.click();
}

function historyRows(pal) {
  return pal.elements.get("#pal-history").children;
}

function button(row, label) {
  return row.children.find((child) => child.textContent === label);
}

test("Ask Pal answers from the source, never from saved answers", async () => {
  const savedAnswer = "Question: When is the dentist appointment?\n\nAnswer: Thursday";
  const pal = createPal({
    items: [structuredClone(dentistNote)],
    books: [{ id: "one", title: "Answers", entries: [
      { id: "a", title: "When is the dentist appointment?", text: savedAnswer,
        sources: [{ title: "Health notes", text: "dentist appointment" }] },
      { id: "b", title: "When is the dentist appointment?", text: "Thursday dentist appointment", sources: [],
        origin: "pal-answer" },
      { id: "c", title: "Dentist", text: "The dentist moved the appointment reminder to the fridge.", sources: [] }
    ] }]
  });
  await new Promise(setImmediate);
  await ask(pal, "When is the dentist appointment?");
  const excerpts = pal.workerRequests.at(-1).excerpts;
  assert.equal(excerpts[0], dentistNote.text);
  assert.ok(excerpts.every((text) => !text.includes("Thursday")), "saved answers are not search input");
  assert.ok(excerpts.some((text) => text.includes("fridge")), "plain notebook notes are still searched");
  const titles = pal.elements.get("#pal-notebook-entries").children.map((row) => row.children[0].children[0].textContent);
  assert.deepEqual(titles, ["Saved answer: When is the dentist appointment?",
    "Saved answer: When is the dentist appointment?", "Dentist"]);
});

test("a new question is not steered by the previous one", async () => {
  const pal = createPal({ items: [structuredClone(groceryNote), structuredClone(dentistNote)] });
  await new Promise(setImmediate);
  await ask(pal, "When is the dentist appointment?");
  await ask(pal, "What groceries do I need?");
  assert.deepEqual([...pal.workerRequests.at(-1).excerpts], [groceryNote.text]);
});

test("declining web search keeps unmatched questions private", async () => {
  const pal = createPal({ items: [structuredClone(dentistNote)], confirmWeb: false });
  await new Promise(setImmediate);
  const asked = pal.workerRequests.length;
  for (const question of ["What is the capital of Mongolia, appointment?", "What is this about?"]) {
    await ask(pal, question);
    assert.equal(pal.workerRequests.length, asked);
    assert.match(pal.elements.get("#assistant-status").textContent, /not sent to the web/);
  }
  assert.equal(pal.requests.filter((request) => request.url.endsWith("/public-search")).length, 0);
});

test("unmatched questions reach the web only after confirmation and share the answer area", async () => {
  const pal = createPal({ items: [structuredClone(dentistNote)] });
  await new Promise(setImmediate);
  const question = "What is the capital of Mongolia?";
  await ask(pal, question);
  const webRequest = pal.requests.find((request) => request.url.endsWith("/public-search"));
  assert.deepEqual(webRequest.operation, { query: question });
  assert.match(pal.elements.get("#assistant-answer").children[0].textContent, /Public answer/);
  assert.equal(pal.history[0].kind, "public");
});

test("matching notes are answered privately without requesting web permission", async () => {
  let confirmations = 0;
  const pal = createPal({ items: [structuredClone(dentistNote)], confirmWeb: () => { confirmations += 1; return true; } });
  await new Promise(setImmediate);
  await ask(pal, "When is the dentist appointment?");
  assert.equal(confirmations, 0);
  assert.equal(pal.requests.filter((request) => request.url.endsWith("/public-search")).length, 0);
  assert.match(pal.elements.get("#assistant-answer").children[0].textContent, /Local answer/);
});

test("a changed account prevents an approved web search from being sent", async () => {
  const pal = createPal({ items: [] });
  await new Promise(setImmediate);
  pal.context.window.ADOSAzureSync.accessToken = async () => {
    pal.setAccount("another-account");
    return "token";
  };
  await ask(pal, "Public question");
  assert.equal(pal.requests.filter((request) => request.url.endsWith("/public-search")).length, 0);
  assert.match(pal.elements.get("#assistant-status").textContent, /account changed/);
});

test("overlong unmatched questions are not sent to web search", async () => {
  const pal = createPal({ items: [] });
  await new Promise(setImmediate);
  await ask(pal, "x".repeat(1001));
  assert.match(pal.elements.get("#assistant-status").textContent, /at most 1,000 characters/);
  assert.equal(pal.requests.filter((request) => request.url.endsWith("/public-search")).length, 0);
});

test("a follow-up keeps the previous source excerpt and needs a first question", async () => {
  const pal = createPal({ items: [structuredClone(dentistNote), structuredClone(groceryNote)] });
  await new Promise(setImmediate);
  await ask(pal, "Which clinic?", "#assistant-ask-follow-up");
  assert.equal(pal.workerRequests.length, 0);
  assert.match(pal.elements.get("#assistant-status").textContent, /Ask a question first/);
  await ask(pal, "When is the dentist appointment?");
  await ask(pal, "What should I bring?", "#assistant-ask-follow-up");
  assert.deepEqual([...pal.workerRequests.at(-1).excerpts], [dentistNote.text]);
  pal.setAccount("another-account");
  await vm.runInContext("refreshAccount()", pal.context);
  const asked = pal.workerRequests.length;
  await ask(pal, "What should I bring?", "#assistant-ask-follow-up");
  assert.equal(pal.workerRequests.length, asked, "a follow-up never reuses another account's source");
});

test("history writes stop if the signed-in account changes while its token is fetched", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const requestCount = pal.requests.length;
  pal.context.window.ADOSAzureSync.accessToken = async () => {
    pal.setAccount("another-account");
    return "token";
  };

  await assert.rejects(
    pal.context.historyRequest({ action: "add", id: "cross-account" }, "account"),
    /signed-in account changed/i
  );
  assert.equal(pal.requests.length, requestCount);
  assert.equal(pal.history.length, 0);
});

test("answers go to history, which saves to a notebook with an origin, deletes and clears", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  await ask(pal, "Useful information?");
  assert.equal(pal.history.length, 1);
  assert.deepEqual(
    { kind: pal.history[0].kind, question: pal.history[0].question, answer: pal.history[0].answer },
    { kind: "private", question: "Useful information?", answer: "Local answer" });
  assert.equal(pal.history[0].sources[0].text, "Useful synthetic information");

  await ask(pal, "Public question");
  assert.deepEqual(pal.history.map((record) => record.kind), ["public", "private"]);
  assert.deepEqual(historyRows(pal).map((row) => row.children[0].children[0].textContent),
    ["Web: Public question", "Pal: Useful information?"]);

  const select = pal.elements.get("#assistant-history-notebook-select");
  select.value = "two";
  select.listeners.change();
  await button(historyRows(pal)[1], "Save to notebook").listeners.click();
  let operation = pal.requests.at(-1).operation;
  assert.deepEqual({ notebookId: operation.notebookId, origin: operation.origin, title: operation.title },
    { notebookId: "two", origin: "pal-answer", title: "Useful information?" });
  assert.match(operation.text, /^Question: Useful information\?\n\nAnswer: Local answer$/);
  await button(historyRows(pal)[0], "Save to notebook").listeners.click();
  operation = pal.requests.at(-1).operation;
  assert.equal(operation.origin, "public-answer");
  assert.equal(operation.sources[0].url, "https://example.com/");

  await button(historyRows(pal)[0], "Delete").listeners.click();
  assert.deepEqual(pal.history.map((record) => record.kind), ["private"]);
  await pal.elements.get("#pal-clear-history").listeners.click();
  assert.equal(pal.history.length, 0);
  assert.match(pal.elements.get("#pal-history").textContent, /No questions yet/);
});

test("answer Save to notebook marks answers and leaves plain notes without an origin", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  pal.elements.get("#assistant-note").value = "A synthetic note";
  await pal.elements.get("#assistant-save-note-notebook").listeners.click();
  assert.equal(Object.hasOwn(pal.requests.at(-1).operation, "origin"), false);
  await ask(pal, "Useful information?");
  await pal.elements.get("#assistant-save-answer-notebook").listeners.click();
  assert.equal(pal.requests.at(-1).operation.origin, "pal-answer");
  await ask(pal, "Public question");
  await pal.elements.get("#assistant-save-answer-notebook").listeners.click();
  assert.equal(pal.requests.at(-1).operation.origin, "public-answer");
});

test("notes and answers keep working when history cannot load", async () => {
  const pal = createPal({ historyAvailable: false });
  await new Promise(setImmediate);
  assert.match(pal.elements.get("#assistant-status").textContent, /Notes and materials are synced/);
  assert.match(pal.elements.get("#pal-history").textContent, /History is unavailable/);
  await ask(pal, "Useful information?");
  assert.match(pal.elements.get("#assistant-answer").children[0].textContent, /Local answer/);
  assert.match(pal.elements.get("#assistant-status").textContent, /not added to history/);
  await pal.elements.get("#assistant-save-answer-notebook").listeners.click();
  assert.equal(pal.books[0].entries.at(-1).origin, "pal-answer");
});

test("a notebook source with a malformed URL does not stop the notebook from rendering", async () => {
  const pal = createPal({ books: [{ id: "one", title: "Links", entries: [
    { id: "a", title: "Broken", text: "Text", sources: [{ title: "Bad", url: "not a url" }] },
    { id: "b", title: "Fine", text: "Text", sources: [] }
  ] }] });
  await new Promise(setImmediate);
  assert.equal(pal.elements.get("#pal-notebook-entries").children.length, 2);
});

const created = "2026-02-01T00:00:00.000Z";

function editablePal(options) {
  return createPal({ books: [{ id: "one", title: "Notes", entries: [
    { id: "e1", title: "Old title", text: "Old text", sources: [{ title: "Clinic", text: "Friday" }], createdAt: created }
  ] }], ...options });
}

function entryRow(pal, index = 0) {
  return pal.elements.get("#pal-notebook-entries").children[index];
}

function noteFields(pal) {
  return { title: pal.elements.get("#pal-entry-title").value, text: pal.elements.get("#pal-entry-text").value };
}

function isEditing(pal) {
  return pal.elements.get("#pal-save-entry").textContent === "Update note" &&
    !pal.elements.get("#pal-cancel-edit").classList.contains("hidden");
}

function conflictShown(pal) {
  return !pal.elements.get("#pal-entry-conflict").classList.contains("hidden");
}

test("editing a notebook entry updates it and gives back the earlier draft", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  pal.elements.get("#pal-entry-title").value = "Unsaved draft";
  pal.elements.get("#pal-entry-text").value = "Draft text";
  button(entryRow(pal), "Edit").listeners.click();
  assert.deepEqual(noteFields(pal), { title: "Old title", text: "Old text" });
  assert.ok(isEditing(pal));
  pal.elements.get("#pal-entry-text").value = "New text";
  await pal.elements.get("#pal-save-entry").listeners.click();
  const operation = pal.requests.at(-1).operation;
  assert.deepEqual({ ...operation }, { action: "update-entry", id: "e1", notebookId: "one", title: "Old title",
    text: "New text", baseUpdatedAt: created });
  assert.equal(pal.books[0].entries.length, 1);
  assert.equal(pal.books[0].entries[0].text, "New text");
  assert.equal(pal.books[0].entries[0].sources[0].title, "Clinic");
  assert.deepEqual(noteFields(pal), { title: "Unsaved draft", text: "Draft text" });
  assert.equal(isEditing(pal), false);
  assert.equal(pal.elements.get("#pal-save-entry").textContent, "Save note to notebook");
  assert.match(pal.elements.get("#pal-notes-status").textContent, /Note updated/);

  const firstVersion = pal.books[0].entries[0].updatedAt;
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "Second edit";
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.equal(pal.requests.at(-1).operation.baseUpdatedAt, firstVersion,
    "the second edit starts from the version the first edit saved");
  assert.equal(pal.books[0].entries[0].text, "Second edit");
});

test("cancelling an edit restores the draft and sends nothing", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  pal.elements.get("#pal-entry-text").value = "Draft text";
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "Changed my mind";
  const before = pal.requests.length;
  pal.elements.get("#pal-cancel-edit").listeners.click();
  assert.equal(pal.requests.length, before);
  assert.deepEqual(noteFields(pal), { title: "", text: "Draft text" });
  assert.equal(isEditing(pal), false);
  assert.equal(pal.books[0].entries[0].text, "Old text");

  button(entryRow(pal), "Edit").listeners.click();
  pal.setAccount("another-account");
  await vm.runInContext("refreshAccount()", pal.context);
  assert.equal(isEditing(pal), false, "switching accounts ends editing");
});

test("a conflicting edit can reload the other device's version and then save", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "My version";
  Object.assign(pal.books[0].entries[0], { text: "Phone version", updatedAt: "2026-02-02T00:00:00.000Z" });
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.ok(conflictShown(pal));
  assert.ok(isEditing(pal));
  assert.match(pal.elements.get("#pal-notes-status").textContent, /changed on another device/);
  assert.equal(pal.books[0].entries[0].text, "Phone version");

  await pal.elements.get("#pal-conflict-reload").listeners.click();
  assert.equal(conflictShown(pal), false);
  assert.ok(isEditing(pal));
  assert.equal(noteFields(pal).text, "Phone version");
  pal.elements.get("#pal-entry-text").value = "Phone version, plus mine";
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.equal(pal.requests.at(-1).operation.baseUpdatedAt, "2026-02-02T00:00:00.000Z");
  assert.equal(pal.books[0].entries[0].text, "Phone version, plus mine");
  assert.equal(isEditing(pal), false);
});

test("a conflicting edit can be kept as a new note without touching the other version", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  pal.elements.get("#pal-entry-text").value = "Draft text";
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "My version";
  Object.assign(pal.books[0].entries[0], { text: "Phone version", updatedAt: "2026-02-02T00:00:00.000Z" });
  await pal.elements.get("#pal-save-entry").listeners.click();
  await pal.elements.get("#pal-conflict-save-new").listeners.click();
  const operation = pal.requests.at(-1).operation;
  assert.deepEqual({ action: operation.action, notebookId: operation.notebookId, title: operation.title, text: operation.text,
    sources: [...operation.sources], hasOrigin: Object.hasOwn(operation, "origin") },
  { action: "add-entry", notebookId: "one", title: "Old title", text: "My version", sources: [], hasOrigin: false });
  assert.deepEqual(pal.books[0].entries.map((entry) => entry.text), ["Phone version", "My version"]);
  assert.equal(isEditing(pal), false);
  assert.equal(conflictShown(pal), false);
  assert.deepEqual(noteFields(pal), { title: "", text: "Draft text" });
});

test("an entry deleted on another device while editing keeps the typed text", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "My version";
  pal.books[0].entries.splice(0);
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.ok(conflictShown(pal));
  await pal.elements.get("#pal-conflict-reload").listeners.click();
  assert.equal(isEditing(pal), false);
  assert.deepEqual(noteFields(pal), { title: "Old title", text: "My version" });
  assert.match(pal.elements.get("#pal-notes-status").textContent, /deleted on another device/);
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.equal(pal.requests.at(-1).operation.action, "add-entry");
  assert.equal(pal.books[0].entries[0].text, "My version");
});

test("typing while an update saves keeps editing from the saved version", async () => {
  let pal;
  pal = editablePal({ beforeFetch: async ({ operation }) => {
    if (operation?.action === "update-entry" && operation.text === "First save") {
      pal.elements.get("#pal-entry-text").value = "Kept typing";
    }
  } });
  await new Promise(setImmediate);
  button(entryRow(pal), "Edit").listeners.click();
  pal.elements.get("#pal-entry-text").value = "First save";
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.ok(isEditing(pal));
  assert.equal(noteFields(pal).text, "Kept typing");
  const savedVersion = pal.books[0].entries[0].updatedAt;
  await pal.elements.get("#pal-save-entry").listeners.click();
  assert.equal(pal.requests.at(-1).operation.baseUpdatedAt, savedVersion);
  assert.equal(pal.books[0].entries[0].text, "Kept typing");
  assert.equal(conflictShown(pal), false);
});

test("deleting the entry being edited ends editing and restores the draft", async () => {
  const pal = editablePal();
  await new Promise(setImmediate);
  pal.elements.get("#pal-entry-text").value = "Draft text";
  button(entryRow(pal), "Edit").listeners.click();
  await button(entryRow(pal), "Delete note").listeners.click();
  assert.equal(pal.books[0].entries.length, 0);
  assert.equal(isEditing(pal), false);
  assert.deepEqual(noteFields(pal), { title: "", text: "Draft text" });
});
