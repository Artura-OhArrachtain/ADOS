"use strict";

const crypto = require("node:crypto");
const { updateDevice } = require("./web-push-state");
const { SyncError } = require("./task-state");

function createWebPushStore(container) {
  function copyState(current) {
    return { id: "push", userId: current.userId, kind: "push", devices: structuredClone(current.devices) };
  }
  async function load(userId) {
    try {
      return (await container.item("push", userId).read()).resource;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }

  async function mutate(userId, change) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await load(userId);
      const outcome = change(current);
      if (!outcome.next) return outcome.result;
      if (Buffer.byteLength(JSON.stringify(outcome.next), "utf8") > 950_000) {
        throw new SyncError(413, "Reminder storage limit reached.");
      }
      try {
        if (current) {
          await container.item("push", userId).replace(outcome.next, {
            accessCondition: { type: "IfMatch", condition: current._etag }
          });
        } else {
          await container.items.create(outcome.next);
        }
        return outcome.result;
      } catch (error) {
        if (error.code !== 409 && error.code !== 412) throw error;
      }
    }
    throw new SyncError(409, "Reminder service is busy; try again.");
  }

  async function update(userId, request) {
    return mutate(userId, (current) => ({ next: updateDevice(current, userId, request), result: null }));
  }

  async function claim(userId, now) {
    return mutate(userId, (current) => {
      if (!current) return { result: null };
      const next = copyState(current);
      for (const device of next.devices) {
        device.claims = (device.claims || []).filter((item) => item.expiresAt > now);
        for (const reminder of device.reminders) {
          const key = `${reminder.id}|${reminder.dueAt}`;
          if (Date.parse(reminder.dueAt) > now || device.delivered.includes(key) ||
              device.claims.some((item) => item.key === key)) continue;
          const claim = { key, token: crypto.randomUUID(), expiresAt: now + 300_000 };
          device.claims.push(claim);
          return {
            next,
            result: { deviceId: device.deviceId, subscription: device.subscription, reminder, claim }
          };
        }
      }
      return { result: null };
    });
  }

  async function settle(userId, item, outcome) {
    return mutate(userId, (current) => {
      const device = current?.devices.find((entry) => entry.deviceId === item.deviceId);
      if (!device || !device.claims.some((claim) => claim.token === item.claim.token)) return { result: null };
      const next = copyState(current);
      const target = next.devices.find((entry) => entry.deviceId === item.deviceId);
      if (outcome === "expired") {
        next.devices = next.devices.filter((entry) => entry.deviceId !== item.deviceId);
      } else {
        target.claims = target.claims.filter((claim) => claim.token !== item.claim.token);
        if (outcome === "sent") target.delivered.push(item.claim.key);
      }
      return { next, result: null };
    });
  }

  async function isCurrent(userId, item) {
    const current = await load(userId);
    const device = current?.devices.find((entry) => entry.deviceId === item.deviceId);
    return Boolean(device && device.claims.some((claim) => claim.token === item.claim.token) &&
      device.reminders.some((reminder) => `${reminder.id}|${reminder.dueAt}` === item.claim.key &&
        reminder.title === item.reminder.title) &&
      JSON.stringify(device.subscription) === JSON.stringify(item.subscription));
  }

  async function* users() {
    const query = container.items.query({
      query: "SELECT c.userId FROM c WHERE c.id = @id AND c.kind = @kind",
      parameters: [{ name: "@id", value: "push" }, { name: "@kind", value: "push" }]
    });
    for await (const { resources } of query.getAsyncIterator()) {
      for (const item of resources) yield item.userId;
    }
  }

  return { update, claim, isCurrent, settle, users };
}

module.exports = { createWebPushStore };
