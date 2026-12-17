"use strict";

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const DEVICE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CATEGORIES = ["Personal", "Work", "Home", "Health"];
const FIELDS = ["title", "date", "time", "category", "completed", "createdAt", "externalUid", "googleEventId", "googleAccountEmail"];
const PRUNE_DAYS = 90;
const ARCHIVE_DAYS = 180;

class SyncError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validDate(date) {
  if (date === "") return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function validateFields(fields, create) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
      Object.keys(fields).some((key) => !FIELDS.includes(key))) {
    throw new SyncError(400, "Invalid task fields.");
  }
  if (create && !["title", "date", "time", "category", "completed", "createdAt"].every((key) => Object.hasOwn(fields, key))) {
    throw new SyncError(400, "New tasks must include all required fields.");
  }
  if (Object.hasOwn(fields, "title") && (typeof fields.title !== "string" || !fields.title.trim() || fields.title.length > 120) ||
      Object.hasOwn(fields, "date") && (typeof fields.date !== "string" || !validDate(fields.date)) ||
      Object.hasOwn(fields, "time") && (typeof fields.time !== "string" || !/^(?:|(?:[01]\d|2[0-3]):[0-5]\d)$/.test(fields.time)) ||
      Object.hasOwn(fields, "category") && !CATEGORIES.includes(fields.category) ||
      Object.hasOwn(fields, "completed") && typeof fields.completed !== "boolean" ||
      Object.hasOwn(fields, "createdAt") && (!Number.isSafeInteger(fields.createdAt) || fields.createdAt < 0)) {
    throw new SyncError(400, "Invalid task fields.");
  }
  for (const key of ["externalUid", "googleEventId", "googleAccountEmail"]) {
    if (Object.hasOwn(fields, key) && !(fields[key] === null && !create) &&
        (typeof fields[key] !== "string" || fields[key].length > 1024)) {
      throw new SyncError(400, "Invalid task metadata.");
    }
  }
}

function pruneOldEntries(state) {
  // TODO: Implement pruning of tombstones, conflict receipts, and archiving of completed tasks
  // This will be called after applyOperations to keep the task document size bounded
  return state;
}

function applyOperations(state, deviceId, operations) {
  if (typeof deviceId !== "string" || !DEVICE_PATTERN.test(deviceId) || !Array.isArray(operations) || operations.length > 100) {
    throw new SyncError(400, "Invalid device or task operations.");
  }
  const tasks = new Map((state.tasks || []).map((task) => [task.id, { ...task }]));
  const deleted = new Set(state.deleted || []);
  const sequences = { ...(state.sequences || {}) };
  const conflictReceipts = { ...(state.conflictReceipts || {}) };
  const deviceConflicts = { ...(conflictReceipts[deviceId] || {}) };
  let lastSequence = sequences[deviceId] || 0;
  let previousSequence = 0;
  const conflicts = [];
  const conflictedIds = new Set();

  for (const operation of operations) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
        !Number.isSafeInteger(operation.sequence) || operation.sequence < 1 ||
        typeof operation.id !== "string" || !ID_PATTERN.test(operation.id) ||
        !["create", "update", "delete"].includes(operation.type) ||
        Object.keys(operation).some((key) => !["sequence", "id", "type", "fields", "base"].includes(key))) {
      throw new SyncError(400, "Invalid task operation.");
    }
    if (operation.sequence <= previousSequence) throw new SyncError(400, "Task operations must be ordered without duplicates.");
    previousSequence = operation.sequence;
    if (operation.sequence <= lastSequence) {
      if (Object.hasOwn(deviceConflicts, operation.sequence)) {
        conflicts.push(deviceConflicts[operation.sequence]);
        conflictedIds.add(deviceConflicts[operation.sequence]);
      }
      continue;
    }
    if (operation.sequence !== lastSequence + 1) {
      // Unlike "busy", this never clears by retrying; the client stops and asks the user.
      throw Object.assign(new SyncError(409, "Task operations are out of sequence."), { reason: "out-of-sequence" });
    }
    if (operation.type === "delete") {
      if (Object.hasOwn(operation, "fields")) throw new SyncError(400, "A delete operation cannot contain fields.");
    } else {
      validateFields(operation.fields, operation.type === "create");
    }
    if (Object.hasOwn(operation, "base")) {
      if (operation.type === "create") throw new SyncError(400, "A create operation cannot contain a base.");
      validateFields(operation.base, operation.type === "delete");
      if (operation.type === "update" &&
          (Object.keys(operation.base).length !== Object.keys(operation.fields).length ||
           Object.keys(operation.fields).some((key) => !Object.hasOwn(operation.base, key)))) {
        throw new SyncError(400, "Task update base must match its fields.");
      }
    }
    const existing = tasks.get(operation.id);
    const hasConcurrentChange = existing && operation.base && (operation.type === "delete"
      ? FIELDS.some((key) => (existing[key] ?? null) !== (operation.base[key] ?? null))
      : Object.keys(operation.fields).some((key) =>
        (existing[key] ?? null) !== (operation.base[key] ?? null) &&
        (existing[key] ?? null) !== (operation.fields[key] ?? null)));
    if (conflictedIds.has(operation.id) || operation.type !== "delete" &&
        (deleted.has(operation.id) || operation.type === "create" && tasks.has(operation.id) ||
         operation.type === "update" && !tasks.has(operation.id)) || hasConcurrentChange) {
      conflicts.push(operation.id);
      conflictedIds.add(operation.id);
      deviceConflicts[operation.sequence] = operation.id;
    } else if (operation.type === "delete") {
      tasks.delete(operation.id);
      deleted.add(operation.id);
    } else {
      if (existing && Object.hasOwn(operation.fields, "createdAt") && operation.fields.createdAt !== existing.createdAt) {
        throw new SyncError(400, "Task creation time cannot be changed.");
      }
      const next = { ...existing, ...operation.fields, id: operation.id };
      for (const key of ["externalUid", "googleEventId", "googleAccountEmail"]) {
        if (next[key] === null) delete next[key];
      }
      tasks.set(operation.id, next);
    }
    lastSequence = operation.sequence;
  }
  sequences[deviceId] = lastSequence;
  // Ensure tombstones array exists for tracking deleted tasks (initialized if not present)
  if (!state.tombstones) state.tombstones = [];

  // Prune old entries after all operations to keep the task document size bounded
  state = pruneOldEntries(state);

  if (Object.keys(deviceConflicts).length) conflictReceipts[deviceId] = deviceConflicts;
  return { tasks: [...tasks.values()], deleted: [...deleted], sequences, conflictReceipts, conflicts };
}

module.exports = { applyOperations, SyncError };
