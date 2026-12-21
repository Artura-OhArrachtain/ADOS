"use strict";

const { applyOperations, SyncError } = require("./task-state");

const DAY_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_DAYS = 180;
const MAX_STATE_BYTES = 950_000;
const MAX_ARCHIVE_PER_WRITE = 99;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const DEVICE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function archiveId(taskId) {
  return `archive:${taskId}`;
}

function archiveTime(task) {
  return Number.isSafeInteger(task.completedAt) ? task.completedAt : task.createdAt;
}

function normalizeDeleted(deleted, now) {
  return new Map((deleted || []).map((item) => {
    const tombstone = typeof item === "string" ? { id: item, at: now } : item;
    return [tombstone.id, { id: tombstone.id, at: Number.isSafeInteger(tombstone.at) ? tombstone.at : now }];
  }));
}

function stateDocument(userId, state, tasks, deleted = state?.deleted || []) {
  return {
    id: "tasks",
    userId,
    tasks,
    deleted,
    sequences: state?.sequences || {},
    acknowledgements: state?.acknowledgements || {},
    deviceLastSeen: state?.deviceLastSeen || {},
    conflictReceipts: state?.conflictReceipts || {}
  };
}

function createTaskStore(container) {
  async function load(userId) {
    try {
      return (await container.item("tasks", userId).read()).resource;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  async function readArchiveItem(userId, taskId) {
    try {
      return (await container.item(archiveId(taskId), userId).read()).resource;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  async function read(userId) {
    const state = await load(userId);
    return state ? { tasks: state.tasks, sequences: state.sequences } : { tasks: [], sequences: {} };
  }

  async function writeBatch(userId, operations) {
    const response = await container.items.batch(operations, userId);
    if (response.statusCode < 400) return;
    const failed = response.resource?.find((item) => item.statusCode >= 400 && item.statusCode !== 424);
    const code = failed?.statusCode || response.statusCode;
    throw Object.assign(new Error(`Task archive transaction returned HTTP ${code}.`), { code });
  }

  async function saveState(userId, state, next, archiveTasks = []) {
    const stateOperation = state
      ? { operationType: "Replace", id: "tasks", ifMatch: state._etag, resourceBody: next }
      : { operationType: "Create", resourceBody: next };
    if (archiveTasks.length) {
      await writeBatch(userId, [
        ...archiveTasks.map(({ task, archivedAt }) => ({
          operationType: "Upsert",
          resourceBody: {
            id: archiveId(task.id),
            userId,
            kind: "task-archive",
            task,
            archivedAt,
            sortKey: `${String(archivedAt).padStart(16, "0")}:${task.id}`
          }
        })),
        stateOperation
      ]);
    } else if (state) {
      await container.item("tasks", userId).replace(next, {
        accessCondition: { type: "IfMatch", condition: state._etag }
      });
    } else {
      await container.items.create(next);
    }
  }

  async function apply(userId, deviceId, operations, options = {}) {
    if (typeof deviceId !== "string" || !DEVICE_PATTERN.test(deviceId) || !Array.isArray(operations)) {
      throw new SyncError(400, "Invalid device or task operations.");
    }
    const acknowledgedSequence = options.acknowledgedSequence ?? 0;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const state = await load(userId);
      const knownSequence = state?.sequences?.[deviceId];
      if (knownSequence === undefined &&
          (acknowledgedSequence > 0 || (operations[0] && operations[0].sequence > 1))) {
        return {
          accountId: userId,
          tasks: state?.tasks || [],
          sequence: 0,
          conflicts: [],
          resetRequired: true
        };
      }

      const createIds = [...new Set(operations
        .filter((operation) => operation?.type === "create" && typeof operation.id === "string")
        .map((operation) => operation.id))];
      if (createIds.some((id) => !ID_PATTERN.test(id))) throw new SyncError(400, "Invalid task operation.");
      const archivedIds = new Set((await Promise.all(createIds.map(async (id) =>
        (await readArchiveItem(userId, id)) ? id : null
      ))).filter(Boolean));
      const result = applyOperations(state || {}, deviceId, operations, {
        ...options,
        acknowledgedSequence,
        archivedIds
      });
      const now = options.now ?? Date.now();
      const archiveTasks = result.tasks
        .filter((task) => task.completed && archiveTime(task) < now - ARCHIVE_DAYS * DAY_MS)
        .slice(0, MAX_ARCHIVE_PER_WRITE)
        .map((task) => ({ task, archivedAt: archiveTime(task) }));
      const archivedTaskIds = new Set(archiveTasks.map(({ task }) => task.id));
      const tasks = result.tasks.filter((task) => !archivedTaskIds.has(task.id));
      const next = stateDocument(userId, result, tasks, result.deleted);
      if (Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_STATE_BYTES) {
        throw new SyncError(413, "Task sync storage limit reached; your tasks remain on this device.");
      }
      try {
        await saveState(userId, state, next, archiveTasks);
        return {
          accountId: userId,
          tasks,
          sequence: result.sequences[deviceId],
          conflicts: result.conflicts
        };
      } catch (error) {
        if (error.code !== 409 && error.code !== 412) throw error;
      }
    }
    throw new SyncError(409, "Task sync is busy; try again.");
  }

  async function readArchive(userId, continuationToken) {
    const iterator = container.items.query({
      query: "SELECT c.task FROM c WHERE c.userId = @userId AND c.kind = @kind ORDER BY c.sortKey DESC",
      parameters: [{ name: "@userId", value: userId }, { name: "@kind", value: "task-archive" }]
    }, {
      partitionKey: userId,
      maxItemCount: 50,
      ...(continuationToken ? { continuationToken } : {})
    });
    const page = await iterator.fetchNext();
    return {
      tasks: page.resources.map((item) => item.task),
      continuationToken: page.continuationToken || null
    };
  }

  async function mutateArchive(userId, taskId, action, now = Date.now()) {
    if (typeof taskId !== "string" || !ID_PATTERN.test(taskId) ||
        !["restore", "delete"].includes(action)) {
      throw new SyncError(400, "Invalid archived task request.");
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const archived = await readArchiveItem(userId, taskId);
      if (!archived) throw new SyncError(404, "Archived task not found.");
      const state = await load(userId);
      const tasks = [...(state?.tasks || [])];
      const tombstones = normalizeDeleted(state?.deleted, now);
      if (action === "restore") {
        if (tasks.some((task) => task.id === taskId)) {
          throw new SyncError(409, "This task already exists in the active task list.");
        }
        const restored = { ...archived.task, completed: false };
        delete restored.completedAt;
        tombstones.delete(taskId);
        tasks.push(restored);
      } else {
        tombstones.set(taskId, { id: taskId, at: now });
      }
      const next = stateDocument(userId, state, tasks, [...tombstones.values()]);
      if (Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_STATE_BYTES) {
        throw new SyncError(413, "Task sync storage limit reached; your tasks remain in the archive.");
      }
      try {
        await writeBatch(userId, [
          state
            ? { operationType: "Replace", id: "tasks", ifMatch: state._etag, resourceBody: next }
            : { operationType: "Create", resourceBody: next },
          { operationType: "Delete", id: archived.id, ifMatch: archived._etag }
        ]);
        return { taskId };
      } catch (error) {
        if (error.code !== 409 && error.code !== 412) throw error;
      }
    }
    throw new SyncError(409, "Task archive is busy; try again.");
  }

  return {
    read,
    apply,
    readArchive,
    restoreArchived: (userId, taskId, now) => mutateArchive(userId, taskId, "restore", now),
    deleteArchived: (userId, taskId, now) => mutateArchive(userId, taskId, "delete", now)
  };
}

module.exports = { createTaskStore };
