import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const optionsSource = await readFile(resolve(projectRoot, "firebase-options.js"), "utf8");
const projectId = optionsSource.match(/projectId:\s*"([^"]+)"/)?.[1];
const vapidKey = optionsSource.match(/export const vapidKey = "([^"]*)"/)?.[1] || "";
const configuredApiOrigin = optionsSource.match(/export const apiBaseUrl = "([^"]*)"/)?.[1] || "";
const apiOrigin = process.env.ADOS_API_BASE_URL || configuredApiOrigin;
const appOrigin = process.env.ADOS_APP_ORIGIN || "https://ados-bc339.web.app";
const failures = [];
const skipped = [];

function pass(message) {
  console.log(`PASS ${message}`);
}

function fail(message) {
  failures.push(message);
  console.error(`FAIL ${message}`);
}

function skip(message) {
  skipped.push(message);
  console.log(`SKIP ${message}`);
}

function isValidVapidKey(key) {
  if (!/^[A-Za-z0-9_-]+$/.test(key) || key.length % 4 === 1) return false;
  const decoded = Buffer.from(key, "base64url");
  return decoded.toString("base64url") === key &&
    decoded.length === 65 &&
    decoded[0] === 4;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { response, body };
}

function requireOk(response, status, label) {
  if (response.status !== status) {
    throw new Error(`${label}: expected HTTP ${status}, received HTTP ${response.status}`);
  }
}

function parseOrigin(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid origin.`);
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${label} must be an HTTPS origin (or local HTTP) without a path.`);
  }
  return url.origin;
}

if (projectId !== "ados-bc339") {
  fail("Firebase Web config does not target ados-bc339.");
} else {
  pass("Firebase Web config targets ados-bc339.");
}

if (isValidVapidKey(vapidKey)) {
  pass("VAPID public key has the expected P-256 public-key encoding.");
} else {
  fail("VAPID public key is malformed; replace it with the complete Firebase Web Push public key.");
}

if (apiOrigin) {
  try {
    const api = parseOrigin(apiOrigin, "ADOS_API_BASE_URL");
    const app = parseOrigin(appOrigin, "ADOS_APP_ORIGIN");

    try {
      const { response, body } = await requestJson(`${api}/api/health`);
      requireOk(response, 200, "Backend health");
      if (body?.status !== "ok") throw new Error("Backend health returned an unexpected response.");
      pass("Backend health endpoint responds.");
    } catch (error) {
      fail(error.message);
    }

    try {
      const response = await fetch(`${api}/api/register-fcm-token`, {
        method: "OPTIONS",
        headers: {
          Origin: app,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type"
        }
      });
      requireOk(response, 204, "Notification API CORS preflight");
      if (response.headers.get("access-control-allow-origin") !== app) {
        throw new Error("Notification API did not allow the configured app origin.");
      }
      pass("Notification API CORS allows the configured app origin.");
    } catch (error) {
      fail(error.message);
    }

    const testDeviceId = randomUUID();
    try {
      const { response } = await requestJson(`${api}/api/register-fcm-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: `integration-test-${randomUUID()}`,
          platform: "web",
          deviceId: testDeviceId
        })
      });
      requireOk(response, 401, "Unauthenticated FCM registration");
      pass("FCM registration rejects unauthenticated requests.");
    } catch (error) {
      fail(error.message);
    }

    const firebaseIdToken = process.env.FIREBASE_ID_TOKEN;
    if (!firebaseIdToken) {
      skip("Firebase Auth API verification; set FIREBASE_ID_TOKEN to a short-lived signed-in user token.");
    } else {
      const registrationToken = `integration-test-${randomUUID()}`;
      const registration = {
        token: registrationToken,
        platform: "web",
        deviceId: testDeviceId
      };
      let registrationSucceeded = false;
      try {
        const { response } = await requestJson(`${api}/api/register-fcm-token`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${firebaseIdToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(registration)
        });
        requireOk(response, 200, "Authenticated FCM registration");
        registrationSucceeded = true;
        pass("Firebase ID token was accepted and test registration was stored.");
      } catch (error) {
        fail(error.message);
      } finally {
        if (registrationSucceeded) {
          try {
            const { response } = await requestJson(`${api}/api/unregister-fcm-token`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${firebaseIdToken}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify(registration)
            });
            requireOk(response, 200, "Test registration cleanup");
            pass("Temporary FCM registration was removed.");
          } catch (error) {
            fail(`Could not clean up the temporary registration: ${error.message}`);
          }
        }
      }
    }
  } catch (error) {
    fail(error.message);
  }
} else {
  fail("Set ADOS_API_BASE_URL to the deployed Vercel API origin.");
}

const calendarAccessToken = process.env.GOOGLE_CALENDAR_ACCESS_TOKEN;
if (!calendarAccessToken) {
  skip("Google Calendar API read; set GOOGLE_CALENDAR_ACCESS_TOKEN from an authorized ADOS session.");
} else {
  try {
    const calendarUrl = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    calendarUrl.searchParams.set("maxResults", "1");
    calendarUrl.searchParams.set("singleEvents", "true");
    calendarUrl.searchParams.set("timeMin", new Date().toISOString());
    const { response, body } = await requestJson(calendarUrl, {
      headers: { Authorization: `Bearer ${calendarAccessToken}` }
    });
    requireOk(response, 200, "Google Calendar API");
    if (!Array.isArray(body?.items)) throw new Error("Google Calendar returned an unexpected response.");
    pass("Google Calendar API read succeeded.");
  } catch (error) {
    fail(error.message);
  }
}

if (process.argv.includes("--send-test-push")) {
  const fcmToken = process.env.FCM_TOKEN;
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (!fcmToken || !serviceAccountPath) {
    fail("--send-test-push requires FCM_TOKEN and FIREBASE_SERVICE_ACCOUNT_PATH.");
  } else {
    try {
      const serviceAccount = JSON.parse(await readFile(serviceAccountPath, "utf8"));
      if (serviceAccount.project_id !== projectId) {
        throw new Error("Firebase Admin credentials belong to a different project.");
      }
      const require = createRequire(resolve(projectRoot, "ados-backend/package.json"));
      const { cert, initializeApp } = require("firebase-admin/app");
      const { getMessaging } = require("firebase-admin/messaging");
      const app = initializeApp(
        { credential: cert(serviceAccount), projectId },
        `ados-integration-test-${Date.now()}`
      );
      try {
        await getMessaging(app).send({
          token: fcmToken,
          notification: {
            title: "ADOS integration test",
            body: "Firebase Cloud Messaging is connected."
          },
          data: { kind: "integration-test" }
        });
      } finally {
        await app.delete();
      }
      pass("FCM test notification was accepted for delivery.");
    } catch (error) {
      fail(`FCM test send failed${error.code ? ` (${error.code})` : ""}.`);
    }
  }
} else {
  skip("Actual FCM delivery; rerun with --send-test-push and local FCM_TOKEN/FIREBASE_SERVICE_ACCOUNT_PATH to send one test notification.");
}

console.log(`\n${failures.length} failure(s), ${skipped.length} skipped check(s).`);
if (failures.length) process.exitCode = 1;
