import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../azure-reminders.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const accountId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");

function createBrowser() {
  const elements = new Map();
  const storage = new Map();
  const requests = [];
  let subscription = null;
  const pushManager = {
    async getSubscription() { return subscription; },
    async subscribe({ applicationServerKey }) {
      subscription = {
        options: { applicationServerKey },
        toJSON() { return { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: {} }; },
        async unsubscribe() { subscription = null; return true; }
      };
      return subscription;
    }
  };
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, { addEventListener() {}, hidden: false, disabled: false, textContent: "" });
      return elements.get(selector);
    }
  };
  const window = {
    isSecureContext: true, PushManager: class {}, Notification: {},
    ADOSAzureSync: { accountId: () => accountId, accessToken: async () => "token" },
    ADOSAccountStore: {
      async flush() {},
      read: () => ({ tasks: [{ id: "a", title: "task", date: "2030-01-01", time: "09:00", completed: false }] })
    },
    addEventListener() {}
  };
  const context = vm.createContext({
    Capacitor: { isNativePlatform: () => false }, LocalNotifications: {},
    scheduleLocalReminders() {}, document, window,
    navigator: { locks: { request: async (_key, callback) => callback() }, serviceWorker: { ready: Promise.resolve({ pushManager }) } },
    Notification: { permission: "granted", requestPermission: async () => "granted" },
    localStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key)
    },
    fetch: async (_url, options) => {
      if (options.body) requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ publicKey }) };
    },
    crypto: { randomUUID: () => deviceId }, atob, Uint8Array, Date, console
  });
  vm.runInContext(source, context);
  return { context, storage, requests, pushManager };
}

test("registers Azure browser reminders and removes them before sign-out", async () => {
  const client = createBrowser();
  await vm.runInContext("enableReminders()", client.context);
  assert.equal(client.requests[0].action, "register");
  assert.equal(client.requests[0].reminders[0].id, "a");
  assert.ok(await client.pushManager.getSubscription());
  await client.context.window.ADOSBrowserReminders.beforeSignOut();
  assert.equal(client.requests[1].action, "unregister");
  assert.equal(await client.pushManager.getSubscription(), null);
  assert.equal(client.storage.size, 0);
});

test("prevents switching accounts while another account owns the browser subscription", async () => {
  const client = createBrowser();
  await vm.runInContext("enableReminders()", client.context);
  assert.throws(() => client.context.window.ADOSBrowserReminders.beforeAccountSwitch("other"), /previous account/);
});

test("restores Android local reminders without a Firebase push plugin", async () => {
  const elements = new Map();
  const scheduled = [];
  const localNotifications = {
    checkPermissions: async () => ({ display: "granted" }),
    checkExactNotificationSetting: async () => ({ exact_alarm: "granted" })
  };
  const window = {
    ADOSAccountStore: { flush: async () => {} },
    ADOSGetTasks: () => [{ id: "a", title: "task", date: "2030-01-01", time: "09:00", completed: false }],
    addEventListener() {}
  };
  const context = vm.createContext({
    Capacitor: { isNativePlatform: () => true }, LocalNotifications: localNotifications,
    scheduleLocalReminders: async (_plugin, reminders) => scheduled.push(reminders),
    document: {
      querySelector(selector) {
        if (!elements.has(selector)) elements.set(selector, { addEventListener() {}, hidden: false, disabled: false, textContent: "" });
        return elements.get(selector);
      }
    },
    window, Date, console
  });
  vm.runInContext(source, context);
  await vm.runInContext("restore()", context);
  assert.ok(scheduled.some((reminders) => reminders[0]?.id === "a"));
  assert.equal(elements.get("#push-connection-status").textContent, "Reminders are scheduled on this Android device.");
});
