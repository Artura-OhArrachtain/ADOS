"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { updateDevice } = require("../src/web-push-state");
const { createWebPushStore } = require("../src/web-push-store");
const { SyncError } = require("../src/task-state");

const deviceId = "de305d54-75b4-431b-adb2-eb6b9e546014";
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/test",
  keys: { p256dh: Buffer.alloc(65, 1).toString("base64url"), auth: Buffer.alloc(16, 2).toString("base64url") }
};
const reminder = { id: "task-1", title: "Test", dueAt: "2030-01-01T10:00:00.000Z" };
const registration = { action: "register", deviceId, subscription, reminders: [reminder] };

function container() {
  const documents = new Map();
  return {
    documents,
    items: {
      async create(value) { documents.set(value.userId, { ...structuredClone(value), _etag: "1" }); }
    },
    item(_id, userId) {
      return {
        async read() {
          if (!documents.has(userId)) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource: structuredClone(documents.get(userId)) };
        },
        async replace(value, options) {
          const previous = documents.get(userId);
          if (previous._etag !== options.accessCondition.condition) throw Object.assign(new Error("conflict"), { code: 412 });
          documents.set(userId, { ...structuredClone(value), _etag: String(Number(previous._etag) + 1) });
        }
      };
    }
  };
}

test("validates push endpoint origins, keys, and reminder schedules", () => {
  assert.equal(updateDevice(null, "user", registration).devices.length, 1);
  for (const endpoint of [
    "https://fcm.googleapis.com.evil.example/token",
    "http://fcm.googleapis.com/token",
    "https://fcm.googleapis.com:444/token",
    "https://localhost/token",
    "https://evil.example@fcm.googleapis.com/token"
  ]) {
    assert.throws(() => updateDevice(null, "user", { ...registration, subscription: { ...subscription, endpoint } }), SyncError);
  }
  assert.throws(() => updateDevice(null, "user", {
    ...registration, subscription: { ...subscription, keys: { ...subscription.keys, auth: "short" } }
  }), SyncError);
  assert.throws(() => updateDevice(null, "user", { ...registration, reminders: [reminder, reminder] }), SyncError);
});

test("claims once, retains delivery state on refresh, and retries expired claims", async () => {
  const mock = container();
  const store = createWebPushStore(mock);
  await store.update("user", registration);
  const now = Date.parse(reminder.dueAt);
  assert.equal(await store.claim("user", now - 1), null);
  const claim = await store.claim("user", now);
  assert.equal(await store.claim("user", now), null);
  await store.settle("user", claim, "sent");
  await store.update("user", registration);
  assert.equal(await store.claim("user", now + 600_000), null);
  await store.update("user", { ...registration, reminders: [{ ...reminder, dueAt: "2030-01-01T11:00:00.000Z" }] });
  const next = await store.claim("user", now + 3_600_000);
  assert.ok(next);
  const retry = await store.claim("user", now + 3_900_001);
  assert.ok(retry);
  assert.notEqual(retry.claim.token, next.claim.token);
});

test("an old delivery cannot remove a replaced subscription or another account", async () => {
  const mock = container();
  const store = createWebPushStore(mock);
  await store.update("first", registration);
  await store.update("second", registration);
  const claim = await store.claim("first", Date.parse(reminder.dueAt));
  assert.equal(await store.isCurrent("first", claim), true);
  await store.update("first", { ...registration, subscription: { ...subscription, endpoint: "https://web.push.apple.com/new" } });
  assert.equal(await store.isCurrent("first", claim), false);
  await store.settle("first", claim, "expired");
  assert.equal(mock.documents.get("first").devices.length, 1);
  await store.update("first", { action: "unregister", deviceId });
  assert.equal(mock.documents.get("first").devices.length, 0);
  assert.equal(mock.documents.get("second").devices.length, 1);
});
