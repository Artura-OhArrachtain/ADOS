"use strict";

const { applyOperations, SyncError } = require("./task-state");

function createTaskStore(container) {
  async function load(userId) {
    try {
      const { resource } = await container.item("tasks", userId).read();
      return resource;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  async function read(userId) {
    const state = await load(userId);
    return state ? { tasks: state.tasks, sequences: state.sequences } : { tasks: [], sequences: {} };
  }

  async function apply(userId, deviceId, operations) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const state = await load(userId);
      const result = applyOperations(state || {}, deviceId, operations);
      const next = {
        id: "tasks",
        userId,
        tasks: result.tasks,
        deleted: result.deleted,
        sequences: result.sequences,
        conflictReceipts: result.conflictReceipts
      };
      if (Buffer.byteLength(JSON.stringify(next), "utf8") > 950_000) {
        throw new SyncError(413, "Task sync storage limit reached; your tasks remain on this device.");
      }
      try {
        if (state) {
          await container.item("tasks", userId).replace(next, {
            accessCondition: { type: "IfMatch", condition: state._etag }
          });
        } else {
          await container.items.create(next);
        }
        return { tasks: result.tasks, sequence: result.sequences[deviceId], conflicts: result.conflicts };
      } catch (error) {
        if (error.code !== 409 && error.code !== 412) throw error;
      }
    }
    throw new SyncError(409, "Task sync is busy; try again.");
  }

  return { read, apply };
}

module.exports = { createTaskStore };
