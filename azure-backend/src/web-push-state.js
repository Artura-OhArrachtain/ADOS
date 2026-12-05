"use strict";

const { SyncError } = require("./task-state");

const DEVICE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK = /^[a-zA-Z0-9_-]{1,128}$/;
const PUSH_HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);

function decodeKey(value, size) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === size && bytes.toString("base64url") === value;
}

function validateSubscription(subscription) {
  if (!subscription || typeof subscription !== "object" || Array.isArray(subscription) ||
      typeof subscription.endpoint !== "string" || subscription.endpoint.length > 2048 ||
      !subscription.keys || typeof subscription.keys !== "object" ||
      !decodeKey(subscription.keys.p256dh, 65) || !decodeKey(subscription.keys.auth, 16)) {
    throw new SyncError(400, "Invalid browser push subscription.");
  }
  let endpoint;
  try {
    endpoint = new URL(subscription.endpoint);
  } catch {
    throw new SyncError(400, "Invalid browser push endpoint.");
  }
  if (endpoint.protocol !== "https:" || !PUSH_HOSTS.has(endpoint.hostname) || endpoint.port ||
      endpoint.username || endpoint.password || endpoint.hash) {
    throw new SyncError(400, "Unsupported browser push endpoint.");
  }
  return { endpoint: endpoint.href, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } };
}

function validateReminders(reminders) {
  if (!Array.isArray(reminders) || reminders.length > 500) throw new SyncError(400, "Invalid reminder schedule.");
  const ids = new Set();
  return reminders.map((reminder) => {
    if (!reminder || typeof reminder !== "object" || Array.isArray(reminder) ||
        typeof reminder.id !== "string" || !TASK.test(reminder.id) || ids.has(reminder.id) ||
        typeof reminder.title !== "string" || !reminder.title.trim() || reminder.title.length > 120 ||
        typeof reminder.dueAt !== "string" || !Number.isFinite(Date.parse(reminder.dueAt))) {
      throw new SyncError(400, "Invalid reminder schedule.");
    }
    ids.add(reminder.id);
    return { id: reminder.id, title: reminder.title, dueAt: new Date(reminder.dueAt).toISOString() };
  });
}

function updateDevice(state, userId, request) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      typeof request.deviceId !== "string" || !DEVICE.test(request.deviceId) ||
      !["register", "unregister"].includes(request.action)) {
    throw new SyncError(400, "Invalid reminder request.");
  }
  const devices = structuredClone(state?.devices || []);
  const index = devices.findIndex((device) => device.deviceId === request.deviceId);
  if (request.action === "unregister") {
    if (index >= 0) devices.splice(index, 1);
  } else {
    const subscription = validateSubscription(request.subscription);
    const reminders = validateReminders(request.reminders);
    if (index < 0 && devices.length >= 10) throw new SyncError(400, "Too many reminder devices.");
    const existing = index < 0 ? null : devices[index];
    const keys = new Set(reminders.map((item) => `${item.id}|${item.dueAt}`));
    const unchanged = new Set(reminders.filter((item) => existing?.reminders.some((previous) =>
      previous.id === item.id && previous.dueAt === item.dueAt && previous.title === item.title
    )).map((item) => `${item.id}|${item.dueAt}`));
    const device = {
      deviceId: request.deviceId,
      subscription,
      reminders,
      delivered: (existing?.delivered || []).filter((item) => keys.has(item)),
      claims: JSON.stringify(existing?.subscription) === JSON.stringify(subscription)
        ? (existing.claims || []).filter((item) => unchanged.has(item.key))
        : []
    };
    if (index < 0) devices.push(device);
    else devices[index] = device;
  }
  return { id: "push", userId, kind: "push", devices };
}

module.exports = { updateDevice, validateSubscription, validateReminders };
