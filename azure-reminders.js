import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { scheduleLocalReminders } from "./local-reminders.mjs";

const API_URL = "https://adosapikwm7bygfcajwe.azurewebsites.net/api/reminders";
const REGISTRATION_KEY = "ados.azure-reminders.v1";
const nativeApp = Capacitor.isNativePlatform();
const signIn = document.querySelector("#push-sign-in");
const enable = document.querySelector("#push-enable");
const signOut = document.querySelector("#push-sign-out");
const status = document.querySelector("#push-connection-status");
const copy = document.querySelector("#reminder-copy");
let enabled = false;
let queue = Promise.resolve();

function setStatus(message) {
  status.textContent = message;
}

function session() {
  return window.ADOSAzureSync;
}

function readRegistration() {
  const raw = localStorage.getItem(REGISTRATION_KEY);
  if (!raw) return null;
  const record = JSON.parse(raw);
  if (!record || typeof record.accountId !== "string" || typeof record.deviceId !== "string") {
    throw new Error("The saved reminder registration is invalid.");
  }
  return record;
}

function reminders() {
  const accountId = session()?.accountId();
  const source = accountId ? window.ADOSAccountStore.read(accountId)?.tasks : window.ADOSGetTasks();
  if (!Array.isArray(source)) throw new Error("Task data is unavailable for reminders.");
  return source.filter((task) => !task.completed && task.date && task.time).map((task) => {
    const due = new Date(`${task.date}T${task.time}:00`);
    if (!Number.isFinite(due.getTime())) throw new Error("A task has an invalid reminder time.");
    return { id: task.id, title: task.title, dueAt: due.toISOString() };
  });
}

async function requestApi(body) {
  const token = await session().accessToken();
  const response = await fetch(API_URL, {
    method: body ? "POST" : "GET",
    headers: body
      ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
      : { Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  if (!response.ok) {
    let message = `Reminder service returned HTTP ${response.status}.`;
    try {
      const payload = await response.json();
      if (typeof payload.error === "string") message = payload.error;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    throw new Error(message);
  }
  return body ? null : response.json();
}

function decodePublicKey(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error("The reminder service returned an invalid public key.");
  const decoded = atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - key.length % 4) % 4));
  const bytes = Uint8Array.from(decoded, (value) => value.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error("The reminder service returned an invalid public key.");
  return bytes;
}

async function syncBrowserReminders() {
  if (!enabled) return;
  if (!session()?.accountId()) throw new Error("Sign in to synchronize browser reminders.");
  if (!navigator.locks) throw new Error("This browser cannot safely synchronize reminders between tabs.");
  await navigator.locks.request("ados-browser-reminders", async () => {
    const accountId = session().accountId();
    const record = readRegistration();
    if (!record || record.accountId !== accountId) throw new Error("Reminder registration belongs to another account.");
    await window.ADOSAccountStore.flush();
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) throw new Error("Browser notification subscription expired. Enable notifications again.");
    await requestApi({ action: "register", deviceId: record.deviceId, subscription: subscription.toJSON(), reminders: reminders() });
    setStatus("Browser reminders are synchronized.");
  });
}

function queueSync() {
  const operation = queue.then(syncReminders, syncReminders);
  queue = operation;
  operation.catch((error) => {
    console.error("Could not update reminders.", error);
    setStatus(`Reminder schedule couldn’t be updated: ${error.message}`);
  });
  return operation;
}

async function syncReminders() {
  if (!enabled) return;
  if (nativeApp) {
    await window.ADOSAccountStore.flush();
    await scheduleLocalReminders(LocalNotifications, reminders());
  } else {
    await syncBrowserReminders();
  }
}

async function enableReminders() {
  enable.disabled = true;
  try {
    if (nativeApp) {
      const permission = await LocalNotifications.requestPermissions();
      if (permission.display !== "granted") throw new Error("Allow notifications in Android settings to enable reminders.");
      enabled = true;
      await queueSync();
      const exact = await LocalNotifications.checkExactNotificationSetting();
      setStatus(exact.exact_alarm === "granted"
        ? "Reminders are scheduled on this Android device."
        : "Reminders are scheduled on this device, but Android may delay them. Enable exact alarms in Android settings.");
      return;
    }
    if (!session()?.accountId()) throw new Error("Sign in to task sync before enabling browser reminders.");
    if (!window.isSecureContext || !navigator.locks || !("serviceWorker" in navigator) ||
        !("PushManager" in window) || !("Notification" in window)) {
      throw new Error("This browser does not support background reminders.");
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Allow notifications in browser settings to enable reminders.");
    await navigator.locks.request("ados-browser-reminders", async () => {
      const accountId = session().accountId();
      const previous = readRegistration();
      if (previous && previous.accountId !== accountId) throw new Error("Sign in to the previous account to remove its reminder registration first.");
      const { publicKey } = await requestApi();
      const key = decodePublicKey(publicKey);
      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        const existing = subscription.options.applicationServerKey;
        if (!existing || !new Uint8Array(existing).every((value, index) => value === key[index]) ||
            existing.byteLength !== key.length) {
          if (!await subscription.unsubscribe()) throw new Error("Could not replace the previous notification subscription.");
          subscription = null;
        }
      }
      if (!subscription) await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      if (session().accountId() !== accountId) throw new Error("The signed-in account changed while enabling reminders.");
      const record = previous || { accountId, deviceId: crypto.randomUUID() };
      localStorage.setItem(REGISTRATION_KEY, JSON.stringify(record));
    });
    enabled = true;
    await queueSync();
  } catch (error) {
    console.error("Could not enable reminders.", error);
    setStatus(error.message || "Could not enable reminders.");
  } finally {
    enable.disabled = false;
  }
}

async function beforeSignOut() {
  if (nativeApp) return;
  const record = readRegistration();
  if (!record || record.accountId !== session()?.accountId()) return;
  const wasEnabled = enabled;
  enabled = false;
  try {
    await queue.catch(() => {});
    await navigator.locks.request("ados-browser-reminders", async () => {
      await requestApi({ action: "unregister", deviceId: record.deviceId });
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription && !await subscription.unsubscribe()) throw new Error("Could not remove the browser reminder subscription.");
      localStorage.removeItem(REGISTRATION_KEY);
    });
  } catch (error) {
    enabled = wasEnabled;
    throw error;
  }
}

window.ADOSBrowserReminders = Object.freeze({
  beforeSignOut,
  beforeAccountSwitch(accountId) {
    if (nativeApp) return;
    const record = readRegistration();
    if (record && record.accountId !== accountId) {
      throw new Error("Sign in to the previous account and remove its browser reminders before switching accounts.");
    }
  }
});

async function restore() {
  try {
    if (nativeApp) {
      signIn.hidden = true;
      signOut.hidden = true;
      enable.disabled = false;
      copy.textContent = "Reminders are scheduled on this Android device. Changes from another device appear after this app synchronizes.";
      if ((await LocalNotifications.checkPermissions()).display === "granted") {
        enabled = true;
        await queueSync();
        const exact = await LocalNotifications.checkExactNotificationSetting();
        setStatus(exact.exact_alarm === "granted"
          ? "Reminders are scheduled on this Android device."
          : "Reminders are scheduled on this device, but Android may delay them. Enable exact alarms in Android settings.");
      } else setStatus("Enable reminders to schedule them on this device.");
      return;
    }
    signIn.hidden = Boolean(session()?.accountId());
    signOut.hidden = true;
    enable.disabled = !session()?.accountId();
    copy.textContent = "Browser background reminders are experimental and may not be delivered. Changes on another device update this schedule after this browser synchronizes.";
    const record = readRegistration();
    enabled = Boolean(record && record.accountId === session()?.accountId() && Notification.permission === "granted");
    if (enabled) await queueSync();
    else setStatus(session()?.accountId() ? "Enable notifications for this browser." : "Sign in to task sync to enable reminders.");
  } catch (error) {
    console.error("Could not restore reminders.", error);
    setStatus(error.message || "Could not restore reminders.");
  }
}

signIn.addEventListener("click", () => document.querySelector("#sync-sign-in").click());
enable.addEventListener("click", () => void enableReminders());
window.addEventListener("ados:tasks-changed", () => void queueSync());
window.addEventListener("ados:sync-auth-changed", () => void restore());
void restore();
