"use strict";

const { SyncError } = require("./task-state");

const MAX_ITEMS = 100;
const MAX_ITEM_BYTES = 100_000;
const MAX_STATE_BYTES = 900_000;
const MAX_NOTEBOOKS = 30;
const MAX_ENTRIES = 100;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validId(id) {
  return typeof id === "string" && idPattern.test(id);
}

function validTitle(title) {
  return typeof title === "string" && !!title.trim() && title.length <= 200;
}

function validateNotebookOperation(operation) {
  if (!operation || typeof operation !== "object" || Array.isArray(operation) || !validId(operation.id)) {
    throw new SyncError(400, "Invalid notebook operation.");
  }
  const allowedByAction = {
    "create-notebook": ["action", "id", "title"],
    "rename-notebook": ["action", "id", "title"],
    "delete-notebook": ["action", "id"],
    "add-entry": ["action", "id", "notebookId", "title", "text", "sources"],
    "delete-entry": ["action", "id", "notebookId"]
  };
  const allowed = Object.hasOwn(allowedByAction, operation.action) ? allowedByAction[operation.action] : undefined;
  if (!allowed || Object.keys(operation).some((key) => !allowed.includes(key)) ||
      (["create-notebook", "rename-notebook", "add-entry"].includes(operation.action) && !validTitle(operation.title)) ||
      (["add-entry", "delete-entry"].includes(operation.action) && !validId(operation.notebookId))) {
    throw new SyncError(400, "Invalid notebook operation.");
  }
  if (operation.action !== "add-entry") return;
  if (typeof operation.text !== "string" || !operation.text.trim() ||
      !Array.isArray(operation.sources) || operation.sources.length > 10 ||
      Buffer.byteLength(JSON.stringify(operation), "utf8") > MAX_ITEM_BYTES) {
    throw new SyncError(400, "Invalid or oversized notebook entry.");
  }
  for (const source of operation.sources) {
    if (!source || typeof source !== "object" || Array.isArray(source) ||
        Object.keys(source).some((key) => !["title", "text", "url"].includes(key)) ||
        !validTitle(source.title) ||
        (typeof source.text !== "string" && typeof source.url !== "string") ||
        ("text" in source && (typeof source.text !== "string" || source.text.length > 5000)) ||
        ("url" in source && (typeof source.url !== "string" || source.url.length > 2048))) {
      throw new SyncError(400, "Invalid notebook source.");
    }
    if ("url" in source) {
      let url;
      try { url = new URL(source.url); } catch { throw new SyncError(400, "Invalid notebook source URL."); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new SyncError(400, "Invalid notebook source URL.");
      }
    }
  }
}

function validateOperation(operation) {
  if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
    throw new SyncError(400, "Invalid assistant operation.");
  }
  if (operation.action === "add") {
    if (Object.keys(operation).some((key) => !["action", "id", "kind", "title", "text"].includes(key)) ||
        typeof operation.id !== "string" || !idPattern.test(operation.id) ||
        !["note", "material"].includes(operation.kind) ||
        typeof operation.title !== "string" || !operation.title.trim() || operation.title.length > 200 ||
        typeof operation.text !== "string" || !operation.text.trim() ||
        Buffer.byteLength(operation.text, "utf8") > MAX_ITEM_BYTES) {
      throw new SyncError(400, "Invalid or oversized note or material.");
    }
  } else if (operation.action === "delete") {
    if (Object.keys(operation).some((key) => !["action", "id"].includes(key)) ||
        typeof operation.id !== "string" || !idPattern.test(operation.id)) {
      throw new SyncError(400, "Invalid assistant deletion.");
    }
  } else {
    throw new SyncError(400, "Unknown assistant operation.");
  }
}

function validateBackup(backup) {
  const invalid = () => { throw new SyncError(400, "Invalid Pal backup."); };
  const objectWithKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  const validTimestamp = (value) => typeof value === "string" &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (!objectWithKeys(backup, ["items", "notebooks"]) ||
      !Array.isArray(backup.items) || backup.items.length > MAX_ITEMS ||
      !Array.isArray(backup.notebooks) || backup.notebooks.length > MAX_NOTEBOOKS) invalid();
  const itemIds = new Set();
  for (const item of backup.items) {
    if (!objectWithKeys(item, ["id", "kind", "title", "text", "createdAt"]) ||
        !validTimestamp(item.createdAt) || itemIds.has(item.id)) invalid();
    validateOperation({ action: "add", id: item.id, kind: item.kind, title: item.title, text: item.text });
    itemIds.add(item.id);
  }
  const notebookIds = new Set();
  let totalEntries = 0;
  for (const notebook of backup.notebooks) {
    if (!objectWithKeys(notebook, ["id", "title", "entries"]) || notebookIds.has(notebook.id) ||
        !Array.isArray(notebook.entries)) invalid();
    validateNotebookOperation({ action: "create-notebook", id: notebook.id, title: notebook.title });
    notebookIds.add(notebook.id);
    const entryIds = new Set();
    for (const entry of notebook.entries) {
      if (!objectWithKeys(entry, ["id", "title", "text", "sources", "createdAt"]) ||
          !validTimestamp(entry.createdAt) || entryIds.has(entry.id)) invalid();
      validateNotebookOperation({ action: "add-entry", id: entry.id, notebookId: notebook.id,
        title: entry.title, text: entry.text, sources: entry.sources });
      entryIds.add(entry.id);
      totalEntries += 1;
    }
  }
  if (totalEntries > MAX_ENTRIES) invalid();
}

function createAssistantStore(container) {
  async function load(userId) {
    try {
      return (await container.item("assistant", userId).read()).resource;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  async function read(userId) {
    const state = await load(userId);
    return state ? state.items : [];
  }

  async function readNotebooks(userId) {
    const state = await load(userId);
    return state?.notebooks || [];
  }

  async function readBackup(userId) {
    const state = await load(userId);
    const backup = { items: state?.items || [], notebooks: state?.notebooks || [] };
    validateBackup(backup);
    return backup;
  }

  async function update(userId, mutate) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const state = await load(userId);
      const items = state ? structuredClone(state.items) : [];
      const notebooks = state?.notebooks ? structuredClone(state.notebooks) : [];
      const result = mutate(items, notebooks);
      if (!result.changed) return result.value;
      const next = { id: "assistant", userId, items, notebooks };
      if (Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_STATE_BYTES) {
        throw new SyncError(413, "Assistant storage is full. Delete an item first.");
      }
      try {
        if (state) {
          await container.item("assistant", userId).replace(next, {
            accessCondition: { type: "IfMatch", condition: state._etag }
          });
        } else {
          await container.items.create(next);
        }
        return result.value;
      } catch (error) {
        if (error.code !== 409 && error.code !== 412) throw error;
      }
    }
    throw new SyncError(409, "Assistant storage is busy; try again.");
  }

  async function apply(userId, operation) {
    validateOperation(operation);
    return update(userId, (items) => {
      const existing = items.find((item) => item.id === operation.id);
      if (operation.action === "add") {
        if (existing) {
          if (existing.kind !== operation.kind || existing.title !== operation.title || existing.text !== operation.text) {
            throw new SyncError(409, "This note or material already exists with different content.");
          }
          return { changed: false, value: items };
        }
        if (items.length >= MAX_ITEMS) throw new SyncError(413, "Assistant storage is full. Delete an item first.");
        items.push({
          id: operation.id,
          kind: operation.kind,
          title: operation.title,
          text: operation.text,
          createdAt: new Date().toISOString()
        });
      } else {
        if (!existing) return { changed: false, value: items };
        items.splice(items.indexOf(existing), 1);
      }
      return { changed: true, value: items };
    });
  }

  async function applyNotebook(userId, operation) {
    validateNotebookOperation(operation);
    return update(userId, (_items, notebooks) => {
      if (operation.action === "create-notebook") {
        const existing = notebooks.find((notebook) => notebook.id === operation.id);
        if (existing) {
          if (existing.title !== operation.title) throw new SyncError(409, "Notebook already exists with a different name.");
          return { changed: false, value: notebooks };
        }
        if (notebooks.length >= MAX_NOTEBOOKS) throw new SyncError(413, "Too many notebooks.");
        notebooks.push({ id: operation.id, title: operation.title, entries: [] });
      } else if (operation.action === "rename-notebook" || operation.action === "delete-notebook") {
        const notebook = notebooks.find((entry) => entry.id === operation.id);
        if (!notebook && operation.action === "delete-notebook") return { changed: false, value: notebooks };
        if (!notebook) throw new SyncError(404, "Notebook not found.");
        if (operation.action === "rename-notebook") notebook.title = operation.title;
        else {
          if (notebook.entries.length) throw new SyncError(409, "Remove the notebook's entries before deleting it.");
          notebooks.splice(notebooks.indexOf(notebook), 1);
        }
      } else {
        const notebook = notebooks.find((entry) => entry.id === operation.notebookId);
        if (!notebook) throw new SyncError(404, "Notebook not found.");
        const existing = notebook.entries.find((entry) => entry.id === operation.id);
        if (operation.action === "delete-entry") {
          if (!existing) return { changed: false, value: notebooks };
          notebook.entries.splice(notebook.entries.indexOf(existing), 1);
        } else {
          if (existing) {
            if (existing.title !== operation.title || existing.text !== operation.text ||
                JSON.stringify(existing.sources) !== JSON.stringify(operation.sources)) {
              throw new SyncError(409, "Notebook entry already exists with different content.");
            }
            return { changed: false, value: notebooks };
          }
          if (notebooks.reduce((count, entry) => count + entry.entries.length, 0) >= MAX_ENTRIES) {
            throw new SyncError(413, "Pal's Notes is full. Delete an entry first.");
          }
          notebook.entries.push({
            id: operation.id, title: operation.title, text: operation.text,
            sources: operation.sources, createdAt: new Date().toISOString()
          });
        }
      }
      return { changed: true, value: notebooks };
    });
  }

  async function mergeBackup(userId, backup) {
    validateBackup(backup);
    return update(userId, (items, notebooks) => {
      const counts = { items: 0, notebooks: 0, entries: 0, skipped: 0 };
      for (const item of backup.items) {
        if (items.some((existing) => existing.id === item.id)) counts.skipped += 1;
        else { items.push(structuredClone(item)); counts.items += 1; }
      }
      for (const saved of backup.notebooks) {
        let notebook = notebooks.find((existing) => existing.id === saved.id);
        if (!notebook) {
          notebook = { id: saved.id, title: saved.title, entries: [] };
          notebooks.push(notebook);
          counts.notebooks += 1;
        } else counts.skipped += 1;
        for (const entry of saved.entries) {
          if (notebook.entries.some((existing) => existing.id === entry.id)) counts.skipped += 1;
          else { notebook.entries.push(structuredClone(entry)); counts.entries += 1; }
        }
      }
      if (items.length > MAX_ITEMS || notebooks.length > MAX_NOTEBOOKS ||
          notebooks.reduce((total, notebook) => total + notebook.entries.length, 0) > MAX_ENTRIES) {
        throw new SyncError(413, "Pal backup exceeds your account's storage limits.");
      }
      return { changed: counts.items + counts.notebooks + counts.entries > 0, value: counts };
    });
  }

  return { read, apply, readNotebooks, applyNotebook, readBackup, mergeBackup };
}

module.exports = { createAssistantStore };
