const REQUIRED = ["title", "date", "time", "category", "completed", "createdAt"];
const OPTIONAL = ["completedAt", "externalUid", "googleEventId", "googleAccountEmail"];
const FIELDS = [...REQUIRED, ...OPTIONAL];

export class TaskConflictError extends Error {
  constructor(id, message) {
    super(message);
    this.taskId = id;
  }
}

function taskMap(tasks) {
  const result = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== "string") {
      throw new Error("A task has unsupported or duplicate data. Export your tasks before synchronizing.");
    }
    if (result.has(task.id)) {
      throw new Error("A task has unsupported or duplicate data. Export your tasks before synchronizing.");
    }
    // Check for missing required fields
    for (const field of REQUIRED) {
      if (!Object.hasOwn(task, field)) {
        throw new Error("A task has unsupported or duplicate data. Export your tasks before synchronizing.");
      }
    }
    // Check for extra fields not in FIELDS (except "id")
    for (const field of Object.keys(task)) {
      if (field !== "id" && !FIELDS.includes(field)) {
        throw new Error("A task has unsupported or duplicate data. Export your tasks before synchronizing.");
      }
    }
    result.set(task.id, task);
  }
  return result;
}

function fieldsFor(task) {
  return Object.fromEntries(FIELDS.filter((field) => Object.hasOwn(task, field)).map((field) => [field, task[field]]));
}

export function captureChanges(state, tasks) {
  const previous = taskMap(state.snapshot);
  const current = taskMap(tasks);
  const operations = [...state.operations];
  let sequence = state.sequence;
  for (const [id, task] of previous) {
    if (!current.has(id)) operations.push({ sequence: ++sequence, id, type: "delete", base: fieldsFor(task) });
  }
  for (const [id, task] of current) {
    const old = previous.get(id);
    if (!old) {
      operations.push({ sequence: ++sequence, id, type: "create", fields: fieldsFor(task) });
      continue;
    }
    if (task.createdAt !== old.createdAt) throw new Error("A task's creation time changed and cannot be synchronized.");
    const fields = {};
    const base = {};
    for (const key of FIELDS) {
      if (task[key] !== old[key]) {
        fields[key] = Object.hasOwn(task, key) ? task[key] : null;
        base[key] = Object.hasOwn(old, key) ? old[key] : null;
      }
    }
    if (Object.keys(fields).length) operations.push({ sequence: ++sequence, id, type: "update", fields, base });
  }
  return { ...state, sequence, operations, snapshot: structuredClone(tasks) };
}

export function applyPending(tasks, operations) {
  const result = taskMap(structuredClone(tasks));
  for (const operation of operations) {
    const existing = result.get(operation.id);
    if (operation.type === "delete") {
      result.delete(operation.id);
    } else if (operation.type === "create") {
      if (existing) throw new TaskConflictError(operation.id, "A task already exists on another device. Your local copy has been kept.");
      result.set(operation.id, { ...operation.fields, id: operation.id });
    } else {
      if (!existing) throw new TaskConflictError(operation.id, "A task was deleted on another device. Your local copy has been kept.");
      const updated = { ...existing, ...operation.fields };
      for (const key of OPTIONAL) if (updated[key] === null) delete updated[key];
      result.set(operation.id, updated);
    }
  }
  return [...result.values()];
}

export function recoverConflicts(remote, local, operations, conflictIds, newId) {
  const conflicts = new Set(conflictIds);
  let merged;
  while (true) {
    try {
      merged = applyPending(remote, operations.filter((operation) => !conflicts.has(operation.id)));
      break;
    } catch (error) {
      if (!(error instanceof TaskConflictError) || conflicts.has(error.taskId)) throw error;
      conflicts.add(error.taskId);
    }
  }
  for (const task of local) {
    if (!conflicts.has(task.id)) continue;
    const copy = structuredClone(task);
    copy.id = newId();
    delete copy.googleEventId;
    delete copy.googleAccountEmail;
    merged.push(copy);
  }
  taskMap(merged);
  return merged;
}

export function mergeInitialTasks(remote, local, newId = () => crypto.randomUUID()) {
  const merged = taskMap(structuredClone(remote));
  for (const [id, task] of taskMap(local)) {
    const existing = merged.get(id);
    if (!existing) {
      merged.set(id, structuredClone(task));
    } else if (FIELDS.some((field) => existing[field] !== task[field])) {
      const copy = structuredClone(task);
      copy.id = newId();
      delete copy.googleEventId;
      delete copy.googleAccountEmail;
      if (merged.has(copy.id)) throw new Error("Could not preserve a conflicting local task.");
      merged.set(copy.id, copy);
    }
  }
  return [...merged.values()];
}
