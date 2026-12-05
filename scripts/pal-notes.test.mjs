import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../assistant.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");

function createPal() {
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
  const books = [
    { id: "one", title: "First", entries: [] },
    { id: "two", title: "Second", entries: [] }
  ];
  const items = [{ title: "Source note", kind: "note", text: "Useful synthetic information" }];
  const requests = [];
  let account = "account";
  const context = vm.createContext({
    document,
    window: {
      ADOSAzureSync: { accountId: () => account, accessToken: async () => "token" },
      addEventListener() {}
    },
    pdfjs: { GlobalWorkerOptions: {} },
    Worker: class {
      addEventListener(type, handler) { if (type === "message") this.onmessage = handler; }
      postMessage(message) { this.onmessage({ data: { id: message.id, answer: "Local answer", index: 0 } }); }
    },
    URL, TextEncoder, console, crypto: { randomUUID: () => "entry-id" },
    fetch: async (url, options) => {
      const operation = options.body && JSON.parse(options.body);
      requests.push({ url, operation });
      if (operation?.action === "add-entry") {
        books.find((book) => book.id === operation.notebookId).entries.push({
          id: operation.id, title: operation.title, text: operation.text, sources: operation.sources
        });
      }
      if (operation?.action === "add") items.push({ ...operation });
      if (operation?.action === "delete") items.splice(items.findIndex((item) => item.id === operation.id), 1);
      return { ok: true, json: async () => {
        if (url.endsWith("/notebooks")) return { notebooks: structuredClone(books) };
        if (url.endsWith("/public-search")) return { answer: "Public answer", sources: [{ title: "Public source", url: "https://example.com/" }] };
        return { items: structuredClone(items) };
      } };
    }
  });
  vm.runInContext(source, context);
  return { context, elements, books, items, requests, setAccount(value) { account = value; } };
}

test("notebook selection stays synchronized between Pal and Pal's Notes", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const notesSelect = pal.elements.get("#pal-notebook-select");
  const answerSelect = pal.elements.get("#assistant-notebook-select");
  const noteSelect = pal.elements.get("#assistant-note-notebook-select");
  const publicSelect = pal.elements.get("#assistant-public-notebook-select");
  answerSelect.value = "two";
  answerSelect.listeners.change();
  assert.equal(notesSelect.value, "two");
  assert.equal(noteSelect.value, "two");
  assert.equal(publicSelect.value, "two");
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

  pal.elements.get("#assistant-public-query").value = "Public question";
  await pal.elements.get("#assistant-public-search").listeners.click();
  const publicSelect = pal.elements.get("#assistant-public-notebook-select");
  publicSelect.value = "two";
  publicSelect.listeners.change();
  await pal.elements.get("#assistant-save-public-notebook").listeners.click();
  operation = pal.requests.at(-1).operation;
  assert.equal(operation.notebookId, "two");
  assert.match(operation.text, /Public answer/);
  assert.equal(operation.sources[0].url, "https://example.com/");
});

test("answers cannot be saved before generation or after changing accounts", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const button = pal.elements.get("#assistant-save-public-notebook");
  const before = pal.requests.length;
  await button.listeners.click();
  assert.equal(pal.requests.length, before);
  assert.match(pal.elements.get("#assistant-status").textContent, /Generate an answer/);
  pal.elements.get("#assistant-public-query").value = "Public question";
  await pal.elements.get("#assistant-public-search").listeners.click();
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
