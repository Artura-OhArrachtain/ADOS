import * as pdfjs from "pdfjs-dist";
import mammoth from "mammoth";
import { createWorker } from "tesseract.js";

const PAL_API_URL = "http://localhost:8000/v1/chat/completions";
const PAL_API_KEY = "sk-my-secret-key";

// Existing API URL for ADOS backend services
const apiUrl = "https://adosapikwm7bygfcajwe.azurewebsites.net/api/assistant";
const status = document.querySelector("#assistant-status");
const notesStatus = document.querySelector("#pal-notes-status");
const noteInput = document.querySelector("#assistant-note");
const fileInput = document.querySelector("#assistant-file");
const questionInput = document.querySelector("#assistant-question");
const itemsElement = document.querySelector("#assistant-items");
const answerElement = document.querySelector("#assistant-answer");
const publicQuery = document.querySelector("#assistant-public-query");
const publicAnswer = document.querySelector("#assistant-public-answer");
const recordButton = document.querySelector("#assistant-record");
const voiceLanguage = document.querySelector("#assistant-voice-language");
const recordProgress = document.querySelector("#assistant-record-progress");
const notebookName = document.querySelector("#pal-notebook-name");
const notebookSelect = document.querySelector("#pal-notebook-select");
const notebookSelects = [
  notebookSelect,
  document.querySelector("#assistant-note-notebook-select"),
  document.querySelector("#assistant-notebook-select"),
  document.querySelector("#assistant-public-notebook-select"),
  document.querySelector("#assistant-history-notebook-select")
];
const notebookEntries = document.querySelector("#pal-notebook-entries");
const entryTitle = document.querySelector("#pal-entry-title");
const entryText = document.querySelector("#pal-entry-text");
const historyElement = document.querySelector("#pal-history");
const saveEntryButton = document.querySelector("#pal-save-entry");
const cancelEditButton = document.querySelector("#pal-cancel-edit");
const entryConflict = document.querySelector("#pal-entry-conflict");
const worker = new Worker("./assistant-worker.js", { type: "module" });
pdfjs.GlobalWorkerOptions.workerSrc = "./assistant-runtime/pdf.worker.min.mjs";
let items = [];
let notebooks = [];
let currentAccount = "";
let accountRevision = 0;
let itemQueue = Promise.resolve();
let notebookQueue = Promise.resolve();
let history = [];
let historyQueue = Promise.resolve();
let lastSource;
let editing;
let privateAnswer;
let publicSearchAnswer;
let recorder;
let recordingBusy = false;
let workerFailure;
let requestId = 0;
const pending = new Map();

function setStatus(message) {
  status.textContent = message;
  notesStatus.textContent = message;
}

worker.addEventListener("message", (event) => {
  if (event.data.type === "progress") {
    if (pending.has(event.data.id)) setStatus(event.data.message);
    return;
  }
  const request = pending.get(event.data.id);
  if (!request) return;
  pending.delete(event.data.id);
  if (event.data.error) request.reject(new Error(event.data.error));
  else request.resolve(event.data);
});
worker.addEventListener("error", (event) => {
  workerFailure = new Error("Local AI worker could not start. Reload the app and try again.");
  for (const request of pending.values()) request.reject(workerFailure);
  pending.clear();
  console.error("Local AI worker failed.", event.message);
  setStatus("Local AI worker could not start. Reload the app and try again.");
});

function localAI(action, data) {
  return new Promise((resolve, reject) => {
    if (workerFailure) {
      reject(workerFailure);
      return;
    }
    const id = ++requestId;
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, action, ...data });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

// Send to Pal API with X-App-ID: ados for isolated history
async function sendToPal(sessionId, userPrompt, onChunk) {
  const res = await fetch(PAL_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${PAL_API_KEY}`,
      "X-App-ID": "ados"
    },
    body: JSON.stringify({
      session_id: sessionId,
      prompt: userPrompt,
      max_tokens: 300
    })
  });

  if (!res.ok) throw new Error(`Pal API error: ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const lines = decoder.decode(value, { stream: true }).split("\n");
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") return;

      const parsed = JSON.parse(data);
      // Supports both Pal's {"content": ...} and OpenAI's {"choices": [{"delta": {"content": ...}}]}
      const token = parsed.content ?? parsed.choices?.[0]?.delta?.content;
      if (token) onChunk(token);
    }
  }
}

async function request(operation, expectedAccount = window.ADOSAzureSync?.accountId()) {
  const revision = accountRevision;
  const execute = async () => {
    const account = window.ADOSAzureSync?.accountId();
    if (!account) throw new Error("Sign in to task sync before using the helper.");
    if (account !== expectedAccount || accountRevision !== revision) throw new Error("The signed-in account changed. Nothing was saved.");
    const token = await window.ADOSAzureSync.accessToken();
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    const response = await fetch(apiUrl, {
      method: operation ? "POST" : "GET",
      headers: operation
        ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
        : { Authorization: `Bearer ${token}` },
      body: operation ? JSON.stringify(operation) : undefined,
      cache: "no-store"
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `Assistant storage failed (HTTP ${response.status}).`);
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (!Array.isArray(body.items)) throw new Error("Assistant storage returned an invalid response.");
    items = body.items;
    renderItems();
  };
  const result = itemQueue.then(execute);
  itemQueue = result.then(() => undefined, () => undefined);
  return result;
}

function renderItems() {
  itemsElement.replaceChildren();
  if (!items.length) {
    itemsElement.textContent = "No notes or materials saved yet.";
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "assistant-item";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${item.kind === "note" ? "Note" : "Material"}: ${item.title}`;
    const text = document.createElement("pre");
    text.textContent = item.text;
    details.append(summary, text);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-action-button secondary";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      if (!confirm(`Delete "${item.title}" from all synced devices?`)) return;
      try {
        await request({ action: "delete", id: item.id });
        setStatus("Deleted from your account.");
      } catch (error) {
        console.error("Could not delete assistant item.", error);
        setStatus(error.message);
      }
    });
    row.append(details, remove);
    itemsElement.append(row);
  }
}

async function notebookRequest(operation, expectedAccount = window.ADOSAzureSync?.accountId()) {
  const revision = accountRevision;
  const execute = async () => {
    const account = window.ADOSAzureSync?.accountId();
    if (!account) throw new Error("Sign in to task sync to use Pal's Notes.");
    if (account !== expectedAccount || accountRevision !== revision) throw new Error("The signed-in account changed.");
    const token = await window.ADOSAzureSync.accessToken();
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    const response = await fetch(`${apiUrl}/notebooks`, {
      method: operation ? "POST" : "GET",
      headers: operation ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { Authorization: `Bearer ${token}` },
      body: operation ? JSON.stringify(operation) : undefined,
      cache: "no-store"
    });
    const body = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(body.error || `Notebook storage failed (HTTP ${response.status}).`), { reason: body.reason });
    }
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (!Array.isArray(body.notebooks)) throw new Error("Notebook storage returned an invalid response.");
    notebooks = body.notebooks;
    renderNotebooks();
  };
  const result = notebookQueue.then(execute);
  notebookQueue = result.then(() => undefined, () => undefined);
  return result;
}

function entryOrigin(entry) {
  if (entry.origin) return entry.origin;
  // Entries saved before origins existed stored answers as "Question: … Answer: …" with their sources.
  if (entry.text.startsWith("Question: ") && entry.sources?.length) {
    return entry.sources.some((source) => source.url) ? "public-answer" : "pal-answer";
  }
  return "note";
}

function renderSource(source) {
  const element = document.createElement("p");
  if (source.url) {
    let url;
    try { url = new URL(source.url); } catch { return undefined; }
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    const link = document.createElement("a");
    link.href = url.href;
    link.textContent = source.title;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    element.append(link);
  } else {
    element.textContent = `Source: ${source.title}\n${source.text}`;
    element.style.whiteSpace = "pre-wrap";
  }
  return element;
}

function renderNotebooks() {
  const selected = notebookSelect.value;
  for (const select of notebookSelects) {
    select.replaceChildren();
    if (!notebooks.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Create a notebook first";
      select.append(option);
    }
    for (const notebook of notebooks) {
      const option = document.createElement("option");
      option.value = notebook.id;
      option.textContent = notebook.title;
      select.append(option);
    }
    if (notebooks.some((notebook) => notebook.id === selected)) select.value = selected;
  }
  notebookEntries.replaceChildren();
  const notebook = notebooks.find((entry) => entry.id === notebookSelect.value);
  if (!notebook) return;
  if (!notebook.entries.length) {
    notebookEntries.textContent = "This notebook is empty.";
    return;
  }
  for (const entry of notebook.entries) {
    const row = document.createElement("div");
    row.className = "assistant-item";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = entryOrigin(entry) === "note" ? entry.title : `Saved answer: ${entry.title}`;
    const text = document.createElement("pre");
    text.textContent = entry.text;
    details.append(summary, text);
    for (const source of entry.sources) {
      const sourceElement = renderSource(source);
      if (sourceElement) details.append(sourceElement);
    }
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.className = "calendar-action-button secondary";
    editButton.textContent = "Edit";
    editButton.addEventListener("click", () => startEdit(notebook, entry));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-action-button secondary";
    remove.textContent = "Delete note";
    remove.addEventListener("click", async () => {
      const account = window.ADOSAzureSync?.accountId();
      if (!confirm(`Delete "${entry.title}" from this notebook on all devices?`)) return;
      try {
        await notebookRequest({ action: "delete-entry", id: entry.id, notebookId: notebook.id }, account);
        if (editing?.id === entry.id) stopEdit();
        setStatus("Deleted from Pal's Notes.");
      } catch (error) {
        console.error("Could not delete notebook entry.", error);
        setStatus(error.message);
      }
    });
    row.append(details, editButton, remove);
    notebookEntries.append(row);
  }
}

// origin is omitted for plain notes: the server treats a missing origin as "note".
async function saveNotebookEntry(title, text, sources, account = window.ADOSAzureSync?.accountId(), origin = undefined) {
  const notebookId = notebookSelect.value;
  if (!notebookId) throw new Error("Create or select a notebook first.");
  if (!title.trim() || !text.trim()) throw new Error("Enter a title and note.");
  await notebookRequest({
    action: "add-entry", id: crypto.randomUUID(), notebookId, title: title.slice(0, 200), text, sources,
    ...(origin ? { origin } : {})
  }, account);
  setStatus("Saved to Pal's Notes and synced to your Azure account.");
}

for (const select of notebookSelects) {
  select.addEventListener("change", () => {
    notebookSelect.value = select.value;
    renderNotebooks();
  });
}
document.querySelector("#pal-create-notebook").addEventListener("click", async () => {
  try {
    const draft = notebookName.value;
    const title = draft.trim();
    if (!title) throw new Error("Enter a notebook name.");
    const id = crypto.randomUUID();
    await notebookRequest({ action: "create-notebook", id, title });
    notebookSelect.value = id;
    renderNotebooks();
    if (notebookName.value === draft) notebookName.value = "";
    setStatus("Notebook created and synced.");
  } catch (error) {
    console.error("Could not create notebook.", error);
    setStatus(error.message);
  }
});
document.querySelector("#pal-rename-notebook").addEventListener("click", async () => {
  try {
    const draft = notebookName.value;
    if (!notebookSelect.value || !draft.trim()) throw new Error("Select a notebook and enter its new name.");
    await notebookRequest({ action: "rename-notebook", id: notebookSelect.value, title: draft.trim() });
    if (notebookName.value === draft) notebookName.value = "";
    setStatus("Notebook renamed and synced.");
  } catch (error) {
    console.error("Could not rename notebook.", error);
    setStatus(error.message);
  }
});
document.querySelector("#pal-delete-notebook").addEventListener("click", async () => {
  const notebook = notebooks.find((entry) => entry.id === notebookSelect.value);
  const account = window.ADOSAzureSync?.accountId();
  if (!notebook) { setStatus("Select a notebook first."); return; }
  if (notebook.entries.length) { setStatus("Delete the notebook's notes before deleting the notebook."); return; }
  if (!confirm(`Delete empty notebook "${notebook.title}" on all devices?`)) return;
  try {
    await notebookRequest({ action: "delete-notebook", id: notebook.id }, account);
    setStatus("Notebook deleted.");
  } catch (error) {
    console.error("Could not delete notebook.", error);
    setStatus(error.message);
  }
});
function findEntry(notebookId, id) {
  return notebooks.find((notebook) => notebook.id === notebookId)?.entries.find((entry) => entry.id === id);
}

// Editing borrows the note fields; the draft that was there before comes back when editing ends.
function setEditing(next) {
  editing = next;
  saveEntryButton.textContent = editing ? "Update note" : "Save note to notebook";
  cancelEditButton.classList.toggle("hidden", !editing);
  entryConflict.classList.toggle("hidden", true);
}

function startEdit(notebook, entry) {
  setEditing({
    account: window.ADOSAzureSync?.accountId(), notebookId: notebook.id, id: entry.id,
    baseUpdatedAt: entry.updatedAt || entry.createdAt,
    draftTitle: editing ? editing.draftTitle : entryTitle.value,
    draftText: editing ? editing.draftText : entryText.value
  });
  entryTitle.value = entry.title;
  entryText.value = entry.text;
  setStatus(`Editing "${entry.title}". Update note saves it on all devices.`);
}

function stopEdit() {
  if (!editing) return;
  entryTitle.value = editing.draftTitle;
  entryText.value = editing.draftText;
  setEditing(undefined);
}

async function updateEntry() {
  const target = editing;
  const title = entryTitle.value;
  const text = entryText.value;
  if (!title.trim() || !text.trim()) throw new Error("Enter a title and note.");
  try {
    await notebookRequest({
      action: "update-entry", id: target.id, notebookId: target.notebookId,
      title: title.trim().slice(0, 200), text, baseUpdatedAt: target.baseUpdatedAt
    }, target.account);
  } catch (error) {
    if (editing === target && ["entry-conflict", "entry-deleted"].includes(error.reason)) {
      entryConflict.classList.toggle("hidden", false);
    }
    throw error;
  }
  if (editing !== target) return;
  if (entryTitle.value === title && entryText.value === text) {
    stopEdit();
  } else {
    // Typed more while saving: keep editing from the version just saved.
    const saved = findEntry(target.notebookId, target.id);
    if (saved) setEditing({ ...target, baseUpdatedAt: saved.updatedAt || saved.createdAt });
  }
  setStatus("Note updated and synced.");
}

saveEntryButton.addEventListener("click", async () => {
  try {
    if (editing) {
      await updateEntry();
      return;
    }
    const title = entryTitle.value;
    const text = entryText.value;
    await saveNotebookEntry(title.trim(), text, []);
    if (entryTitle.value === title && entryText.value === text) {
      entryTitle.value = "";
      entryText.value = "";
    }
  } catch (error) {
    console.error("Could not save notebook note.", error);
    setStatus(error.message);
  }
});

cancelEditButton.addEventListener("click", () => {
  stopEdit();
  setStatus("Edit cancelled. The note was not changed.");
});

document.querySelector("#pal-conflict-reload").addEventListener("click", async () => {
  const target = editing;
  if (!target) return;
  try {
    await notebookRequest(undefined, target.account);
    if (editing !== target) return;
    const latest = findEntry(target.notebookId, target.id);
    if (!latest) {
      setEditing(undefined);
      setStatus("This note was deleted on another device. Your text is still here; Save note to notebook keeps it.");
      return;
    }
    setEditing({ ...target, baseUpdatedAt: latest.updatedAt || latest.createdAt });
    entryTitle.value = latest.title;
    entryText.value = latest.text;
    setStatus("Loaded the latest version from your other device.");
  } catch (error) {
    console.error("Could not reload the note.", error);
    setStatus(error.message);
  }
});

document.querySelector("#pal-conflict-save-new").addEventListener("click", async () => {
  const target = editing;
  if (!target) return;
  try {
    const title = entryTitle.value.trim();
    const text = entryText.value;
    if (!title || !text.trim()) throw new Error("Enter a title and note.");
    await notebookRequest({
      action: "add-entry", id: crypto.randomUUID(), notebookId: target.notebookId, title: title.slice(0, 200), text, sources: []
    }, target.account);
    if (editing === target) stopEdit();
    setStatus("Saved your version as a new note. The other device's version is unchanged.");
  } catch (error) {
    console.error("Could not save the note as new.", error);
    setStatus(error.message);
  }
});

async function save(kind, title, text, account = window.ADOSAzureSync?.accountId()) {
  if (!text.trim()) throw new Error("There is no text to save.");
  if (new TextEncoder().encode(text).length > 100_000) {
    throw new Error("The extracted text is too large to save. Split it into smaller materials.");
  }
  await request({ action: "add", id: crypto.randomUUID(), kind, title: title.slice(0, 200), text }, account);
  setStatus("Saved and synced to your Azure account.");
}

const STOPWORDS = new Set(("the and for are was were what when where which who whom whose why how does did " +
  "has have had having with from that this these those there their theirs they them then than into onto about " +
  "after before your yours you our ours out not can could would should will shall may might must its also just " +
  "only over under again more most some any all each both very too here been being doing done get got").split(" "));

function searchExcerpts(question) {
  const terms = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []))]
    .filter((term) => !STOPWORDS.has(term));
  if (!terms.length) return [];
  const needed = Math.ceil(terms.length / 2);
  // Saved answers are never search input: they repeat the question's words and would outrank their own source.
  const notes = notebooks.flatMap((notebook) => notebook.entries
    .filter((entry) => entryOrigin(entry) === "note")
    .map((entry) => ({ title: `${notebook.title}: ${entry.title}`, text: entry.text, rank: 1 })));
  const found = [];
  for (const item of [...items.map(({ title, text }) => ({ title, text, rank: 0 })), ...notes]) {
    for (let offset = 0; offset < item.text.length; offset += 900) {
      const text = item.text.slice(offset, offset + 1100);
      const lower = text.toLowerCase();
      const score = terms.filter((term) => lower.includes(term)).length;
      if (score >= needed) found.push({ title: item.title, text, score, rank: item.rank });
    }
  }
  return found.sort((a, b) => b.score - a.score || a.rank - b.rank).slice(0, 4);
}

async function historyRequest(operation, expectedAccount = window.ADOSAzureSync?.accountId(), usePalApi = false) {
  const revision = accountRevision;
  const execute = async () => {
    const account = window.ADOSAzureSync?.accountId();
    if (!account) throw new Error("Sign in to task sync to use Pal history.");
    if (account !== expectedAccount || accountRevision !== revision) throw new Error("The signed-in account changed.");

    let url;
    let headers = {};

    if (usePalApi) {
      // Use Pal API for isolated history - ADOS chats stay separate from pal-web sessions
      const sessionId = operation?.session_id || "ados-current";
      url = `http://localhost:8000/v1/history/${sessionId}`;
      headers = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAL_API_KEY}`,
        "X-App-ID": "ados"
      };
    } else {
      // Use existing Azure backend for ADOS notebook/pal-notes history
      const token = await window.ADOSAzureSync.accessToken();
      if (account !== expectedAccount || accountRevision !== revision) throw new Error("The signed-in account changed.");
      url = `${apiUrl}/history`;
      headers = operation ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { Authorization: `Bearer ${token}` };
    }

    const response = await fetch(url, {
      method: operation ? "POST" : "GET",
      headers,
      body: operation ? JSON.stringify(operation) : undefined,
      cache: "no-store"
    });

    if (usePalApi) {
      // Pal API returns history directly, not wrapped in {error: ...}
      if (!response.ok) throw new Error(`Pal history API error: ${response.status}`);
      const body = await response.json().catch(() => ({}));
      if (!Array.isArray(body)) throw new Error("Pal history returned an invalid response.");
      history = body;
    } else {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `History storage failed (HTTP ${response.status}).`);
      if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
      if (!Array.isArray(body.history)) throw new Error("History storage returned an invalid response.");
      history = body.history;
    }

    renderHistory();
  };
  const result = historyQueue.then(execute);
  historyQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function addHistory(record, account, usePalApi = false) {
  try {
    await historyRequest({ action: "add", id: crypto.randomUUID(), ...record }, account, usePalApi);
  } catch (error) {
    console.error("Could not add to Pal history.", error);
    setStatus(`The answer is ready, but it was not added to history: ${error.message}`);
  }
}

function renderHistory(message) {
  historyElement.replaceChildren();
  if (message || !history.length) {
    historyElement.textContent = message || "No questions yet. Answers from Ask Pal and public search appear here.";
    return;
  }
  for (const record of history) {
    const row = document.createElement("div");
    row.className = "assistant-item";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${record.kind === "public" ? "Web" : "Pal"}: ${record.question}`;
    const answer = document.createElement("p");
    answer.textContent = record.answer;
    answer.style.whiteSpace = "pre-wrap";
    details.append(summary, answer);
    for (const source of record.sources) {
      const sourceElement = renderSource(source);
      if (sourceElement) details.append(sourceElement);
    }
    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "calendar-action-button secondary";
    saveButton.textContent = "Save to notebook";
    saveButton.addEventListener("click", async () => {
      try {
        await saveNotebookEntry(record.question, `Question: ${record.question}\n\nAnswer: ${record.answer}`,
          record.sources, window.ADOSAzureSync?.accountId(), record.kind === "public" ? "public-answer" : "pal-answer");
      } catch (error) {
        console.error("Could not save history to a notebook.", error);
        setStatus(error.message);
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-action-button secondary";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      try {
        await historyRequest({ action: "delete", id: record.id }, undefined, true);
        setStatus("Removed from Pal history.");
      } catch (error) {
        console.error("Could not delete history.", error);
        setStatus(error.message);
      }
    });
    row.append(details, saveButton, remove);
    historyElement.append(row);
  }
}

document.querySelector("#pal-clear-history").addEventListener("click", async () => {
  if (!history.length) { setStatus("Pal history is already empty."); return; }
  if (!confirm("Clear Pal history on all devices? Notebook entries are kept.")) return;
  try {
    await historyRequest({ action: "clear" }, undefined, true);
    setStatus("Pal history cleared.");
  } catch (error) {
    console.error("Could not clear history.", error);
    setStatus(error.message);
  }
});

async function ocr(image) {
  const engine = await createWorker("eng", 1, {
    workerPath: "./assistant-runtime/ocr/worker.min.js",
    corePath: "./assistant-runtime/ocr",
    langPath: "./assistant-runtime/ocr",
    cacheMethod: "none"
  });
  try {
    return (await engine.recognize(image)).data.text;
  } finally {
    await engine.terminate();
  }
}

async function extract(file) {
  if (file.size > 10_000_000) throw new Error("Choose a file smaller than 10 MB.");
  const name = file.name.toLowerCase();
  if (name.endsWith(".txt") || name.endsWith(".md")) return file.text();
  if (name.endsWith(".docx")) {
    const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return result.value;
  }
  if (["image/png", "image/jpeg", "image/webp"].includes(file.type)) return ocr(file);
  if (name.endsWith(".pdf")) {
    const loading = pdfjs.getDocument({ data: await file.arrayBuffer() });
    try {
      const pdf = await loading.promise;
      if (pdf.numPages > 20) throw new Error("Choose a PDF with no more than 20 pages.");
      const pages = [];
      for (let index = 1; index <= pdf.numPages; index += 1) {
        setStatus(`Reading PDF page ${index} of ${pdf.numPages}…`);
        const page = await pdf.getPage(index);
        const contents = await page.getTextContent();
        let text = contents.items.map((item) => item.str || "").join(" ").trim();
        if (!text) {
          const viewport = page.getViewport({ scale: 1.5 });
          if (viewport.width * viewport.height > 16_000_000) throw new Error("A PDF page is too large to scan.");
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
          text = await ocr(canvas);
        }
        if (!text.trim()) throw new Error(`No text was recognized on PDF page ${index}.`);
        pages.push(`Page ${index}:\n${text}`);
        page.cleanup();
      }
      return pages.join("\n\n");
    } finally {
      await loading.destroy();
    }
  }
  throw new Error("Unsupported file type.");
}

document.querySelector("#assistant-save-note").addEventListener("click", async () => {
  try {
    const draft = noteInput.value;
    await save("note", draft.trim().slice(0, 80), draft);
    if (noteInput.value === draft) noteInput.value = "";
  } catch (error) {
    console.error("Could not save note.", error);
    setStatus(error.message);
  }
});

document.querySelector("#assistant-save-note-notebook").addEventListener("click", async () => {
  try {
    await saveNotebookEntry(noteInput.value.trim().slice(0, 80), noteInput.value, []);
  } catch (error) {
    console.error("Could not save note to notebook.", error);
    setStatus(error.message);
  }
});

for (const [selector, getAnswer, origin] of [
  ["#assistant-save-answer-notebook", () => privateAnswer, "pal-answer"],
  ["#assistant-save-public-notebook", () => publicSearchAnswer, "public-answer"]
]) {
  document.querySelector(selector).addEventListener("click", async () => {
    try {
      const answer = getAnswer();
      if (!answer) throw new Error("Generate an answer before saving it to a notebook.");
      await saveNotebookEntry(answer.title, answer.text, answer.sources, answer.account, origin);
    } catch (error) {
      console.error("Could not save Pal's answer.", error);
      setStatus(error.message);
    }
  });
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    const account = window.ADOSAzureSync?.accountId();
    if (!account) throw new Error("Sign in to task sync before uploading materials.");
    setStatus("Extracting text on this device…");
    const text = await extract(file);
    await save("material", file.name, text, account);
  } catch (error) {
    console.error("Could not process material.", error);
    setStatus(error.message);
  } finally {
    fileInput.value = "";
  }
});

async function askPal(followUp) {
  try {
    if (!window.ADOSAzureSync?.accountId()) throw new Error("Sign in to task sync before using the helper.");
    const question = questionInput.value.trim();
    if (!question) throw new Error("Enter a question first.");
    const account = window.ADOSAzureSync.accountId();
    const revision = accountRevision;
    let excerpts = searchExcerpts(question);
    if (followUp) {
      // A follow-up keeps the previous answer's source excerpt in play; the previous answer itself is never input.
      if (!lastSource || lastSource.account !== account) throw new Error("Ask a question first, then ask a follow-up about its source.");
      excerpts = [{ title: lastSource.title, text: lastSource.text },
        ...excerpts.filter((excerpt) => excerpt.text !== lastSource.text)].slice(0, 4);
    }
    if (!excerpts.length) throw new Error("No matching notes or materials found. Try different words.");
    setStatus("Preparing a local answer; the first model download may be large…");
    // Build context from excerpts to prepend to the prompt
    let context = "";
    if (excerpts.length > 0) {
      context = "Context from your notes and materials:\n";
      excerpts.forEach((excerpt, i) => {
        context += `${i + 1}. ${excerpt.title}: ${excerpt.text}\n`;
      });
      context += "\n";
    }
    const fullPrompt = context + question;
    let fullAnswer = "";
    const tokens = [];
    await sendToPal(account, fullPrompt, (token) => {
      tokens.push(token);
    });
    fullAnswer = tokens.join("");

    if (!fullAnswer) throw new Error("Pal returned no answer.");

    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (typeof fullAnswer !== "string") throw new Error("Pal returned an invalid answer.");

    const answerIndex = 0; // Since we're using context from excerpts, use the first/excerpt index

    // Split answer into sections by double newline delimiter
    const sections = fullAnswer.split(/\n\n+/).filter((s) => s.trim().length > 0);

    answerElement.replaceChildren();

    if (sections.length > 1) {
      // Multi-section answer: display as tabs
      const tabsContainer = document.createElement("div");
      tabsContainer.className = "pal-answer-tabs";

      const sectionsContainer = document.createElement("div");
      sectionsContainer.className = "pal-answer-sections";

      // Create tabs for each section
      sections.forEach((sectionText, i) => {
        const tabButton = document.createElement("button");
        tabButton.className = "pal-answer-tab" + (i === 0 ? " pal-answer-active" : "");
        tabButton.textContent = `Section ${i + 1}`;
        tabButton.setAttribute("aria-controls", `pal-section-${i}`);
        tabButton.addEventListener("click", () => {
          // Remove active class from all tabs
          document.querySelectorAll(".pal-answer-tab").forEach((tb) => tb.classList.remove("pal-answer-active"));
          // Remove active class from all sections
          document.querySelectorAll(".pal-answer-section").forEach((sc) => sc.classList.remove("pal-answer-active"));
          // Add active class to clicked tab and corresponding section
          tabButton.classList.add("pal-answer-active");
          const section = document.getElementById(`pal-section-${i}`);
          if (section) section.classList.add("pal-answer-active");
        });
        tabsContainer.append(tabButton);

        const sectionDiv = document.createElement("div");
        sectionDiv.className = "pal-answer-section" + (i === 0 ? " pal-answer-active" : "");
        sectionDiv.id = `pal-section-${i}`;
        sectionDiv.textContent = sectionText;
        sectionsContainer.append(sectionDiv);
      });

      answerElement.append(tabsContainer, sectionsContainer);
    } else {
      // Single section: display as before
      const response = document.createElement("p");
      response.textContent = fullAnswer;
      answerElement.append(response);
    }

    // Source excerpts remain the same regardless of section count
    for (const excerpt of [excerpts[answerIndex]]) {
      const source = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = `Source: ${excerpt.title}`;
      const text = document.createElement("pre");
      text.textContent = excerpt.text;
      source.append(heading, text);
      answerElement.append(source);
    }
    const source = excerpts[answerIndex];
    privateAnswer = {
      account, title: question, text: `Question: ${question}\n\nAnswer: ${fullAnswer}`,
      sources: [{ title: source.title.slice(0, 200), text: source.text }]
    };
    lastSource = { account, title: source.title, text: source.text };
    setStatus("Answer generated on this device. Check the source excerpts.");
    await addHistory({ kind: "private", question, answer: fullAnswer, sources: privateAnswer.sources }, account, true);
  } catch (error) {
    console.error("Could not answer question.", error);
    setStatus(error.message);
  }
}

document.querySelector("#assistant-ask").addEventListener("click", () => askPal(false));
document.querySelector("#assistant-ask-follow-up").addEventListener("click", () => askPal(true));

document.querySelector("#assistant-public-search").addEventListener("click", async () => {
  try {
    const account = window.ADOSAzureSync?.accountId();
    if (!account) throw new Error("Sign in to task sync before searching.");
    const revision = accountRevision;
    const query = publicQuery.value.trim();
    if (!query) throw new Error("Enter a public question first.");
    const token = await window.ADOSAzureSync.accessToken();
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    setStatus("Searching the public web with Groq and Exa…");
    const response = await fetch(`${apiUrl}/public-search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      cache: "no-store"
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Public search failed (HTTP ${response.status}).`);
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (typeof result.answer !== "string" || !Array.isArray(result.sources)) throw new Error("Invalid public search response.");
    publicAnswer.replaceChildren();
    const answer = document.createElement("p");
    answer.textContent = result.answer;
    publicAnswer.append(answer);
    const heading = document.createElement("p");
    heading.textContent = "Search sources (check these independently):";
    publicAnswer.append(heading);
    const list = document.createElement("ul");
    for (const source of result.sources) {
      let url;
      try { url = new URL(source.url); } catch { continue; }
      if (!["http:", "https:"].includes(url.protocol)) continue;
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = url.href;
      link.textContent = source.title;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.append(link);
      list.append(item);
    }
    publicAnswer.append(list);
    publicSearchAnswer = {
      account, title: query, text: `Question: ${query}\n\nAnswer: ${result.answer}`,
      sources: result.sources.filter((source) => typeof source.title === "string" && source.title.trim() &&
          typeof source.url === "string" && /^https?:\/\//i.test(source.url))
        .slice(0, 10).map((source) => ({ title: source.title.slice(0, 200), url: source.url }))
    };
    setStatus("Public search complete. Check the linked sources.");
    await addHistory({ kind: "public", question: query, answer: result.answer, sources: publicSearchAnswer.sources }, account, true);
  } catch (error) {
    console.error("Could not search the public web.", error);
    setStatus(error.message);
  }
});

recordButton.addEventListener("click", async () => {
  if (recorder?.state === "recording") {
    recorder.stop();
    return;
  }
  if (recordingBusy) return;
  recordingBusy = true;
  recordButton.disabled = true;
  try {
    if (!window.ADOSAzureSync?.accountId()) throw new Error("Sign in to task sync before recording.");
    const account = window.ADOSAzureSync.accountId();
    const revision = accountRevision;
    const language = voiceLanguage.value;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error("The signed-in account changed.");
    }
    const chunks = [];
    try {
      recorder = new MediaRecorder(stream);
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
    const activeRecorder = recorder;
    let recordTimer;
    let recordError;
    activeRecorder.addEventListener("dataavailable", (event) => { if (event.data.size) chunks.push(event.data); });
    activeRecorder.addEventListener("error", (event) => {
      recordError = event.error || new Error("Recording failed.");
    });
    activeRecorder.addEventListener("stop", async () => {
      clearInterval(recordTimer);
      stream.getTracks().forEach((track) => track.stop());
      recordButton.textContent = "Record voice note";
      recordButton.disabled = true;
      recordProgress.textContent = "";
      try {
        if (recordError) throw recordError;
        if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
        setStatus("Transcribing locally; the first model download may be large…");
        const audio = new AudioContext();
        try {
          const decoded = await audio.decodeAudioData(await new Blob(chunks).arrayBuffer());
          const duration = Math.min(decoded.duration, 60);
          const offline = new OfflineAudioContext(1, Math.ceil(duration * 16000), 16000);
          const source = offline.createBufferSource();
          source.buffer = decoded;
          source.connect(offline.destination);
          source.start(0, 0, duration);
          const samples = (await offline.startRendering()).getChannelData(0);
          const result = await localAI("transcribe", { audio: samples, language });
          if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
          noteInput.value = `${noteInput.value}${noteInput.value ? "\n" : ""}${result.text}`;
          setStatus(decoded.duration > 60
            ? "The first minute was transcribed. Review it before saving."
            : "Transcription ready. Review it before saving.");
        } finally {
          await audio.close();
        }
      } catch (error) {
        console.error("Could not transcribe voice note.", error);
        setStatus(error.message);
      } finally {
        recordingBusy = false;
        recordButton.disabled = false;
      }
    }, { once: true });
    try {
      activeRecorder.start();
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
    recordButton.textContent = "Stop recording";
    recordButton.disabled = false;
    const started = Date.now();
    recordProgress.textContent = "Recording: 0:00 / 1:00";
    recordTimer = setInterval(() => {
      const seconds = Math.min(60, Math.floor((Date.now() - started) / 1000));
      recordProgress.textContent = `Recording: ${seconds === 60 ? "1:00" : `0:${String(seconds).padStart(2, "0")}`} / 1:00`;
      if (seconds >= 60 && activeRecorder.state === "recording") activeRecorder.stop();
    }, 1000);
    setStatus("Recording. Select Stop recording when finished.");
  } catch (error) {
    console.error("Could not start recording.", error);
    setStatus(error.message || "Could not start recording.");
    recordingBusy = false;
    recordButton.disabled = false;
  }
});

async function refreshAccount() {
  const account = window.ADOSAzureSync?.accountId() || "";
  if (account !== currentAccount) {
    accountRevision += 1;
    if (recorder?.state === "recording") recorder.stop();
    currentAccount = account;
    items = [];
    notebooks = [];
    history = [];
    lastSource = undefined;
    setEditing(undefined);
    privateAnswer = undefined;
    publicSearchAnswer = undefined;
    noteInput.value = "";
    questionInput.value = "";
    answerElement.replaceChildren();
    publicQuery.value = "";
    publicAnswer.replaceChildren();
    notebookName.value = "";
    entryTitle.value = "";
    entryText.value = "";
    renderItems();
    renderNotebooks();
    renderHistory();
  }
  if (!account) {
    setStatus("Sign in to task sync to use your helper.");
    return;
  }
  try {
    await request();
    await notebookRequest(undefined, account);
    setStatus("Notes and materials are synced to your Azure account.");
  } catch (error) {
    console.error("Could not load assistant storage.", error);
    setStatus(error.message);
    return;
  }
  // History is optional: if it cannot load, notes and notebooks still work.
  try {
    await historyRequest(undefined, account, true);
  } catch (error) {
    console.error("Could not load Pal history.", error);
    if (window.ADOSAzureSync?.accountId() === account) renderHistory(`History is unavailable: ${error.message}`);
  }
}

window.addEventListener("ados:sync-auth-changed", () => void refreshAccount());
window.addEventListener("ados:pal-backup-imported", () => void refreshAccount());
document.querySelector('[data-view="assistant"]').addEventListener("click", () => void refreshAccount());
document.querySelector('[data-view="pal-notes"]').addEventListener("click", () => void refreshAccount());
const helperButton = document.querySelector("#pal-show-helper");
const materialsButton = document.querySelector("#pal-show-materials");
for (const [button, showMaterials] of [[helperButton, false], [materialsButton, true]]) {
  button.addEventListener("click", () => {
    document.querySelector("#pal-helper-panel").classList.toggle("hidden", showMaterials);
    document.querySelector("#pal-materials-panel").classList.toggle("hidden", !showMaterials);
    helperButton.setAttribute("aria-pressed", String(!showMaterials));
    materialsButton.setAttribute("aria-pressed", String(showMaterials));
    if (showMaterials) void refreshAccount();
  });
}
renderNotebooks();
renderHistory();
void refreshAccount();
