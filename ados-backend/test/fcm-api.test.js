"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const registerToken = require("../api/register-fcm-token");
const unregisterToken = require("../api/unregister-fcm-token");
const health = require("../api/health");
const { tokenDocumentId, validateBody } = require("../lib/fcm-api");
const { validateReminderSync } = require("../lib/reminder-api");
const { sendDueReminders } = require("../lib/reminder-scheduler");
const syncRemindersHandler = require("../api/sync-reminders");
const sendDueRemindersHandler = require("../api/send-due-reminders");

const DEVICE_ID = "de305d54-75b4-431b-adb2-eb6b9e546014";

function createResponse() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    ended: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    }
  };
}

function createRequest({ method = "POST", origin, authorization, body } = {}) {
  return {
    method,
    headers: {
      ...(origin ? { origin } : {}),
      ...(authorization ? { authorization } : {})
    },
    body
  };
}

test("validates and hashes FCM tokens without using raw tokens as document IDs", () => {
  const token = "fcm-registration-token-value-123456";
  assert.deepEqual(validateBody({ token, platform: "web", deviceId: DEVICE_ID }), {
    token,
    platform: "web",
    deviceId: DEVICE_ID
  });
  assert.equal(validateBody({ token: "short", platform: "web", deviceId: DEVICE_ID }), null);
  assert.equal(validateBody({ token, platform: "ios", deviceId: DEVICE_ID }), null);
  assert.equal(validateBody({ token, platform: "web", deviceId: "not-a-uuid" }), null);
  assert.equal(tokenDocumentId(token).length, 64);
  assert.notEqual(tokenDocumentId(token), token);
});

test("answers allowed preflight requests without authentication", async () => {
  const response = createResponse();
  await registerToken(createRequest({
    method: "OPTIONS",
    origin: "http://127.0.0.1:8000"
  }), response);

  assert.equal(response.statusCode, 204);
  assert.equal(response.headers["access-control-allow-origin"], "http://127.0.0.1:8000");
  assert.equal(response.ended, true);
});

test("allows the configured ADOS hosting origins by default", async () => {
  const previousOrigins = process.env.ALLOWED_ORIGINS;
  const previousCorsOrigin = process.env.CORS_ORIGIN;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.CORS_ORIGIN;
  try {
    for (const origin of ["https://ados-bc339.web.app", "https://ados-fmdx.netlify.app"]) {
      const response = createResponse();
      await registerToken(createRequest({ method: "OPTIONS", origin }), response);
      assert.equal(response.statusCode, 204);
      assert.equal(response.headers["access-control-allow-origin"], origin);
    }
  } finally {
    if (previousOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = previousOrigins;
    if (previousCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = previousCorsOrigin;
  }
});

test("adds CORS_ORIGIN to an explicit ALLOWED_ORIGINS list", async () => {
  const previousOrigins = process.env.ALLOWED_ORIGINS;
  const previousCorsOrigin = process.env.CORS_ORIGIN;
  process.env.ALLOWED_ORIGINS = "https://ados-bc339.web.app";
  process.env.CORS_ORIGIN = "https://ados-fmdx.netlify.app";
  try {
    const response = createResponse();
    await registerToken(createRequest({
      method: "OPTIONS",
      origin: "https://ados-fmdx.netlify.app"
    }), response);
    assert.equal(response.statusCode, 204);
    assert.equal(response.headers["access-control-allow-origin"], "https://ados-fmdx.netlify.app");
  } finally {
    if (previousOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = previousOrigins;
    if (previousCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = previousCorsOrigin;
  }
});

test("rejects origins not in the CORS allowlist", async () => {
  const response = createResponse();
  await registerToken(createRequest({
    origin: "https://untrusted.example",
    body: { token: "fcm-registration-token-value-123456", platform: "web", deviceId: DEVICE_ID }
  }), response);

  assert.equal(response.statusCode, 403);
  assert.match(response.body.error, /origin is not allowed/i);
});

test("rejects malformed registration bodies before authentication", async () => {
  const response = createResponse();
  await registerToken(createRequest({ body: { token: "short", platform: "web" } }), response);

  assert.equal(response.statusCode, 400);
});

test("requires a Firebase bearer token for valid registration requests", async () => {
  const response = createResponse();
  await unregisterToken(createRequest({
    body: { token: "fcm-registration-token-value-123456", platform: "android", deviceId: DEVICE_ID }
  }), response);

  assert.equal(response.statusCode, 401);
});

test("health endpoint reports readiness without exposing configuration", () => {
  const response = createResponse();
  health(createRequest({ method: "GET" }), response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { status: "ok" });
});

test("validates device-scoped reminder snapshots and rejects duplicate task IDs", () => {
  const dueAt = "2026-12-03T02:00:00.000Z";
  const snapshot = validateReminderSync({
    deviceId: DEVICE_ID,
    tasks: [
      { id: "task-1", title: "Take a break", completed: false, dueAt },
      { id: "task-2", title: "No reminder", completed: true, dueAt: null }
    ]
  });

  assert.equal(snapshot.deviceId, DEVICE_ID);
  assert.equal(snapshot.tasks.length, 2);
  assert.equal(snapshot.tasks[0].dueAt.toISOString(), dueAt);
  assert.equal(validateReminderSync({
    deviceId: DEVICE_ID,
    tasks: [
      { id: "same", title: "One", completed: false, dueAt },
      { id: "same", title: "Two", completed: false, dueAt }
    ]
  }), null);
  assert.equal(validateReminderSync({
    deviceId: DEVICE_ID,
    tasks: [{ id: "task-1", title: "Invalid", completed: false, dueAt: "tomorrow" }]
  }), null);
});

test("requires Firebase authentication before synchronizing reminders", async () => {
  const response = createResponse();
  await syncRemindersHandler(createRequest({
    body: {
      deviceId: DEVICE_ID,
      tasks: [{ id: "task-1", title: "Take a break", completed: false, dueAt: null }]
    }
  }), response);

  assert.equal(response.statusCode, 401);
});

test("sends a due reminder to matching device tokens and removes the completed schedule", async () => {
  const now = new Date("2026-12-03T02:01:00.000Z");
  let reminder = {
    uid: "firebase-user",
    deviceId: DEVICE_ID,
    taskId: "task-1",
    title: "Take a break",
    status: "pending",
    attempts: 0,
    runAt: new Date("2026-12-03T02:00:00.000Z"),
    scheduledAt: new Date("2026-12-03T02:00:00.000Z")
  };
  let deleted = false;
  const ref = {
    get: async () => ({ exists: !deleted, data: () => ({ ...reminder }) }),
    update: async (updates) => { reminder = { ...reminder, ...updates }; },
    delete: async () => { deleted = true; }
  };
  const reminderDoc = { id: "reminder-id", ref, data: () => ({ ...reminder }) };
  const tokenDocs = [{
    id: "token-id",
    ref: { get: async () => ({ exists: true }), delete: async () => {} },
    data: () => ({ uid: "firebase-user", deviceId: DEVICE_ID, token: "fcm-token" })
  }];
  const db = {
    collection(name) {
      if (name === "scheduled_reminders") {
        const query = {
          where() { return this; },
          orderBy() { return this; },
          limit() { return this; },
          get: async () => ({ docs: deleted ? [] : [reminderDoc] })
        };
        return query;
      }
      return {
        where() {
          return { get: async () => ({ docs: tokenDocs }) };
        }
      };
    },
    runTransaction: async (callback) => callback({
      get: (documentRef) => documentRef.get(),
      update: (documentRef, updates) => documentRef.update(updates)
    })
  };
  let sentMessage;
  const messaging = {
    sendEachForMulticast: async (message) => {
      sentMessage = message;
      return { responses: [{ success: true }] };
    }
  };

  const result = await sendDueReminders({ db, messaging, now });

  assert.deepEqual(result, { sent: 1, skipped: 0, retried: 0, failed: 0 });
  assert.equal(sentMessage.tokens[0], "fcm-token");
  assert.equal(sentMessage.notification.body, "Take a break");
  assert.equal(deleted, true);
});

test("protects the due-reminder endpoint with the configured cron secret", async () => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "0123456789abcdef0123456789abcdef";
  const response = createResponse();
  try {
    await sendDueRemindersHandler(createRequest({
      method: "GET",
      authorization: "Bearer wrong-secret"
    }), response);
  } finally {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  }

  assert.equal(response.statusCode, 401);
});
