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
  const requests = [];
  const context = vm.createContext({
    document,
    window: {
      ADOSAzureSync: { accountId: () => "account", accessToken: async () => "token" },
      addEventListener() {}
    },
    pdfjs: { GlobalWorkerOptions: {} },
    Worker: class { addEventListener() {} },
    URL, TextEncoder, console, crypto: { randomUUID: () => "entry-id" },
    fetch: async (url, options) => {
      const operation = options.body && JSON.parse(options.body);
      requests.push({ url, operation });
      if (operation?.action === "add-entry") {
        books.find((book) => book.id === operation.notebookId).entries.push({
          id: operation.id, title: operation.title, text: operation.text, sources: operation.sources
        });
      }
      return { ok: true, json: async () => url.endsWith("/notebooks") ? { notebooks: structuredClone(books) } : { items: [] } };
    }
  });
  vm.runInContext(source, context);
  return { context, elements, books, requests };
}

test("notebook selection stays synchronized between Pal and Pal's Notes", async () => {
  const pal = createPal();
  await new Promise(setImmediate);
  const notesSelect = pal.elements.get("#pal-notebook-select");
  const answerSelect = pal.elements.get("#assistant-notebook-select");
  answerSelect.value = "two";
  answerSelect.listeners.change();
  assert.equal(notesSelect.value, "two");
  await vm.runInContext('saveNotebookEntry("Question", "Answer", [])', pal.context);
  assert.equal(pal.requests.at(-1).operation.notebookId, "two");
  notesSelect.value = "one";
  notesSelect.listeners.change();
  assert.equal(answerSelect.value, "one");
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
