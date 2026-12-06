import * as pdfjs from "pdfjs-dist";
import mammoth from "mammoth";
import { createWorker } from "tesseract.js";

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
  document.querySelector("#assistant-public-notebook-select")
];
const notebookEntries = document.querySelector("#pal-notebook-entries");
const entryTitle = document.querySelector("#pal-entry-title");
const entryText = document.querySelector("#pal-entry-text");
const worker = new Worker("./assistant-worker.js", { type: "module" });
pdfjs.GlobalWorkerOptions.workerSrc = "./assistant-runtime/pdf.worker.min.mjs";
let items = [];
let notebooks = [];
let currentAccount = "";
let accountRevision = 0;
let itemQueue = Promise.resolve();
let notebookQueue = Promise.resolve();
let lastQuestion = "";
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
    if (!response.ok) throw new Error(body.error || `Notebook storage failed (HTTP ${response.status}).`);
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (!Array.isArray(body.notebooks)) throw new Error("Notebook storage returned an invalid response.");
    notebooks = body.notebooks;
    renderNotebooks();
  };
  const result = notebookQueue.then(execute);
  notebookQueue = result.then(() => undefined, () => undefined);
  return result;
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
    summary.textContent = entry.title;
    const text = document.createElement("pre");
    text.textContent = entry.text;
    details.append(summary, text);
    for (const source of entry.sources) {
      const sourceElement = document.createElement("p");
      if (source.url) {
        const url = new URL(source.url);
        if (["http:", "https:"].includes(url.protocol)) {
          const link = document.createElement("a");
          link.href = url.href;
          link.textContent = source.title;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          sourceElement.append(link);
        }
      } else {
        sourceElement.textContent = `Source: ${source.title}\n${source.text}`;
        sourceElement.style.whiteSpace = "pre-wrap";
      }
      details.append(sourceElement);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "calendar-action-button secondary";
    remove.textContent = "Delete note";
    remove.addEventListener("click", async () => {
      const account = window.ADOSAzureSync?.accountId();
      if (!confirm(`Delete "${entry.title}" from this notebook on all devices?`)) return;
      try {
        await notebookRequest({ action: "delete-entry", id: entry.id, notebookId: notebook.id }, account);
        setStatus("Deleted from Pal's Notes.");
      } catch (error) {
        console.error("Could not delete notebook entry.", error);
        setStatus(error.message);
      }
    });
    row.append(details, remove);
    notebookEntries.append(row);
  }
}

async function saveNotebookEntry(title, text, sources, account = window.ADOSAzureSync?.accountId()) {
  const notebookId = notebookSelect.value;
  if (!notebookId) throw new Error("Create or select a notebook first.");
  if (!title.trim() || !text.trim()) throw new Error("Enter a title and note.");
  await notebookRequest({ action: "add-entry", id: crypto.randomUUID(), notebookId, title: title.slice(0, 200), text, sources }, account);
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
document.querySelector("#pal-save-entry").addEventListener("click", async () => {
  try {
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

async function save(kind, title, text, account = window.ADOSAzureSync?.accountId()) {
  if (!text.trim()) throw new Error("There is no text to save.");
  if (new TextEncoder().encode(text).length > 100_000) {
    throw new Error("The extracted text is too large to save. Split it into smaller materials.");
  }
  await request({ action: "add", id: crypto.randomUUID(), kind, title: title.slice(0, 200), text }, account);
  setStatus("Saved and synced to your Azure account.");
}

function searchExcerpts(question) {
  const terms = new Set((`${lastQuestion} ${question}`.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []));
  const found = [];
  const savedEntries = notebooks.flatMap((notebook) => notebook.entries.map((entry) => ({
    title: `${notebook.title}: ${entry.title}`, text: entry.text
  })));
  for (const item of [...items, ...savedEntries]) {
    for (let offset = 0; offset < item.text.length; offset += 900) {
      const text = item.text.slice(offset, offset + 1100);
      const lower = text.toLowerCase();
      const score = [...terms].filter((term) => lower.includes(term)).length;
      if (score) found.push({ title: item.title, text, score });
    }
  }
  return found.sort((a, b) => b.score - a.score).slice(0, 4);
}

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

for (const [selector, getAnswer] of [
  ["#assistant-save-answer-notebook", () => privateAnswer],
  ["#assistant-save-public-notebook", () => publicSearchAnswer]
]) {
  document.querySelector(selector).addEventListener("click", async () => {
    try {
      const answer = getAnswer();
      if (!answer) throw new Error("Generate an answer before saving it to a notebook.");
      await saveNotebookEntry(answer.title, answer.text, answer.sources, answer.account);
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

document.querySelector("#assistant-ask").addEventListener("click", async () => {
  try {
    if (!window.ADOSAzureSync?.accountId()) throw new Error("Sign in to task sync before using the helper.");
    const question = questionInput.value.trim();
    if (!question) throw new Error("Enter a question first.");
    const excerpts = searchExcerpts(question);
    if (!excerpts.length) throw new Error("No matching notes or materials found. Try different words.");
    setStatus("Preparing a local answer; the first model download may be large…");
    const account = window.ADOSAzureSync.accountId();
    const revision = accountRevision;
    const result = await localAI("answer", {
      question,
      excerpts: excerpts.map((entry) => entry.text)
    });
    if (window.ADOSAzureSync.accountId() !== account || accountRevision !== revision) throw new Error("The signed-in account changed.");
    if (typeof result.answer !== "string" || !excerpts[result.index]) throw new Error("Pal returned an invalid answer.");
    answerElement.replaceChildren();
    const response = document.createElement("p");
    response.textContent = result.answer;
    answerElement.append(response);
    for (const excerpt of [excerpts[result.index]]) {
      const source = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = `Source: ${excerpt.title}`;
      const text = document.createElement("pre");
      text.textContent = excerpt.text;
      source.append(heading, text);
      answerElement.append(source);
    }
    privateAnswer = {
      account, title: question, text: `Question: ${question}\n\nAnswer: ${result.answer}`,
      sources: [{ title: excerpts[result.index].title.slice(0, 200), text: excerpts[result.index].text }]
    };
    lastQuestion = question;
    setStatus("Answer generated on this device. Check the source excerpts.");
  } catch (error) {
    console.error("Could not answer question.", error);
    setStatus(error.message);
  }
});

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
      sources: result.sources.filter((source) => typeof source.title === "string" && typeof source.url === "string")
        .slice(0, 10).map((source) => ({ title: source.title.slice(0, 200), url: source.url }))
    };
    setStatus("Public search complete. Check the linked sources.");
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
    lastQuestion = "";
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
void refreshAccount();
