// Legacy Firebase client retained for the existing hosted deployment; the Azure build uses azure-reminders.js.
import { Capacitor } from "@capacitor/core";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";
import { PushNotifications } from "@capacitor/push-notifications";
import { LocalNotifications } from "@capacitor/local-notifications";
import { getToken, onMessage } from "firebase/messaging";
import { apiBaseUrl, app as firebaseApp, getMessagingService, vapidKey } from "./firebase-config.js";
import { scheduleLocalReminders } from "./local-reminders.mjs";

const DEVICE_ID_KEY = "ados.push.device-id.v1";
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const signInButton = document.querySelector("#push-sign-in");
const enableButton = document.querySelector("#push-enable");
const signOutButton = document.querySelector("#push-sign-out");
const statusElement = document.querySelector("#push-connection-status");
const reminderCopy = document.querySelector("#reminder-copy");
const nativeApp = Capacitor.isNativePlatform();
let activeNativeToken = "";
let nativeTokenWaiter = null;
let nativeListenersPromise = null;
let foregroundMessagesListening = false;
let pushRegistrationEnabled = false;
let reminderSyncQueue = Promise.resolve();

function getDeviceId() {
  const savedId = localStorage.getItem(DEVICE_ID_KEY);
  if (savedId && DEVICE_ID_PATTERN.test(savedId)) return savedId;

  const deviceId = crypto.randomUUID();
  localStorage.setItem(DEVICE_ID_KEY, deviceId);
  return deviceId;
}

function setStatus(message) {
  if (statusElement) statusElement.textContent = message;
}

function announce(title, message) {
  window.dispatchEvent(new CustomEvent("ados:toast", { detail: { title, message } }));
}

function announcePushReminder(title, message, taskId) {
  if (typeof taskId === "string" && taskId) {
    const event = new CustomEvent("ados:push-reminder", {
      cancelable: true,
      detail: { taskId }
    });
    if (!window.dispatchEvent(event)) return;
  }
  announce(title, message);
}

function getApiEndpoint(path) {
  const configuredBase = apiBaseUrl.trim();
  if (!configuredBase) {
    throw new Error("Set the ADOS API URL in firebase-options.js before enabling push notifications.");
  }

  let base;
  try {
    base = new URL(configuredBase);
  } catch {
    throw new Error("The ADOS API URL in firebase-options.js is invalid.");
  }

  const isLoopback = base.hostname === "localhost" || base.hostname === "127.0.0.1";
  if (base.protocol !== "https:" && !isLoopback) {
    throw new Error("The ADOS API must use HTTPS outside local development.");
  }
  if (base.pathname !== "/" || base.search || base.hash) {
    throw new Error("Set the ADOS API base URL to its origin only, without a path.");
  }

  return new URL(`/api/${path}`, base).toString();
}

async function getSignedInUser() {
  const { user } = await FirebaseAuthentication.getCurrentUser();
  return user || null;
}

async function callAuthenticatedApi(path, body) {
  const user = await getSignedInUser();
  if (!user) throw new Error("Sign in with Google before using notification reminders.");

  const { token: idToken } = await FirebaseAuthentication.getIdToken();
  if (!idToken) throw new Error("Firebase did not provide an authentication token.");

  const response = await fetch(getApiEndpoint(path), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    cache: "no-store"
  });

  let result = null;
  try {
    result = await response.json();
  } catch {
    result = null;
  }
  if (!response.ok) {
    throw new Error(result?.error || `The notification API returned HTTP ${response.status}.`);
  }
  return result;
}

async function callTokenApi(path, token, platform) {
  await callAuthenticatedApi(path, { token, platform, deviceId: getDeviceId() });
}

function createReminderSnapshot() {
  const tasks = typeof window.ADOSGetTasks === "function" ? window.ADOSGetTasks() : [];
  return tasks.map((task) => {
    let dueAt = null;
    if (
      typeof task.date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(task.date) &&
      typeof task.time === "string" &&
      /^\d{2}:\d{2}$/.test(task.time)
    ) {
      const dueDate = new Date(`${task.date}T${task.time}:00`);
      if (Number.isFinite(dueDate.getTime())) dueAt = dueDate.toISOString();
    }

    return {
      id: task.id,
      title: task.title,
      completed: task.completed,
      dueAt
    };
  });
}

async function syncScheduledReminders() {
  if (!pushRegistrationEnabled) return;
  if (nativeApp) {
    await scheduleLocalReminders(LocalNotifications, createReminderSnapshot());
    return;
  }
  await callAuthenticatedApi("sync-reminders", {
    deviceId: getDeviceId(),
    tasks: createReminderSnapshot()
  });
}

function enqueueReminderSync() {
  const operation = reminderSyncQueue.then(syncScheduledReminders, syncScheduledReminders);
  reminderSyncQueue = operation;
  return operation;
}

function queueReminderSync() {
  void enqueueReminderSync().catch((error) => {
    console.error("Could not synchronize scheduled reminders.", error);
    setStatus(`Reminder schedule couldn’t be updated: ${error.message || "API request failed."}`);
  });
}

function updateAuthUi(user) {
  if (nativeApp) {
    if (signInButton) signInButton.hidden = true;
    if (enableButton) enableButton.disabled = false;
    if (signOutButton) signOutButton.hidden = true;
    if (reminderCopy) reminderCopy.textContent = "Reminders are scheduled on this Android device. Changes from another device appear after this app synchronizes.";
    setStatus("Enable reminders to schedule them on this device.");
    return;
  }
  if (signInButton) signInButton.hidden = Boolean(user);
  if (enableButton) enableButton.disabled = !user;
  if (signOutButton) signOutButton.hidden = !user;
  if (user) {
    const displayName = user.displayName || user.email || "Google account";
    setStatus(`Signed in as ${displayName}. Enable notifications when you’re ready.`);
  } else {
    setStatus("Sign in to register this device for reminders.");
  }
}

async function getWebMessaging() {
  const messaging = await getMessagingService();
  if (!messaging) {
    throw new Error("Push notifications aren’t supported in this browser.");
  }
  return messaging;
}

function validateVapidPublicKey() {
  const base64 = vapidKey.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+$/.test(base64)) {
    throw new Error("The Firebase VAPID public key is invalid; copy it from Firebase Console.");
  }

  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  let decoded;
  try {
    decoded = atob(padded);
  } catch {
    throw new Error("The Firebase VAPID public key is invalid; copy it from Firebase Console.");
  }
  if (decoded.length !== 65 || decoded.charCodeAt(0) !== 4) {
    throw new Error("The Firebase VAPID public key is incomplete; copy the full key from Firebase Console.");
  }
}

async function registerWebToken({ requestPermission }) {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) {
    throw new Error("Web push requires HTTPS (or localhost) and service-worker support.");
  }
  validateVapidPublicKey();
  getApiEndpoint("register-fcm-token");
  if (!("Notification" in window)) {
    throw new Error("This browser doesn’t support notifications.");
  }

  let permission = Notification.permission;
  if (permission === "default" && requestPermission) {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    throw new Error(permission === "denied"
      ? "Notifications are blocked in browser settings."
      : "Allow notifications to register this device.");
  }

  const registration = await navigator.serviceWorker.register("./service-worker.js", { type: "module" });
  const messaging = await getWebMessaging();
  const token = await getToken(messaging, {
    vapidKey,
    serviceWorkerRegistration: registration
  });
  if (!token) throw new Error("Firebase didn’t return a push token for this browser.");

  await callTokenApi("register-fcm-token", token, "web");
  pushRegistrationEnabled = true;
  listenForWebMessages(messaging);
  return token;
}

function listenForWebMessages(messaging) {
  if (foregroundMessagesListening) return;
  foregroundMessagesListening = true;
  onMessage(messaging, (payload) => {
    const title = payload.notification?.title || "ADOS reminder";
    const message = payload.notification?.body || "You have a reminder.";
    announcePushReminder(title, message, payload.data?.taskId);
  });
}

function waitForNativeToken() {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      nativeTokenWaiter = null;
      reject(new Error("Timed out waiting for Firebase to register this Android device."));
    }, 20_000);
    nativeTokenWaiter = {
      resolve: (token) => {
        clearTimeout(timeout);
        nativeTokenWaiter = null;
        resolve(token);
      },
      reject: (error) => {
        clearTimeout(timeout);
        nativeTokenWaiter = null;
        reject(error);
      }
    };
  });
}

async function addNativePushListeners() {
  if (!nativeListenersPromise) {
    nativeListenersPromise = Promise.all([
      PushNotifications.addListener("registration", ({ value }) => {
        activeNativeToken = value;
        if (nativeTokenWaiter) {
          nativeTokenWaiter.resolve(value);
        } else {
          void callTokenApi("register-fcm-token", value, "android")
            .then(async () => {
              pushRegistrationEnabled = true;
              await syncScheduledReminders();
              setStatus("Android push token and reminders are up to date.");
            })
            .catch((error) => {
              console.error("Could not refresh the Android push token.", error);
              setStatus(error.message);
            });
        }
      }),
      PushNotifications.addListener("registrationError", ({ error }) => {
        nativeTokenWaiter?.reject(new Error(error || "Firebase couldn’t register this Android device."));
      }),
      PushNotifications.addListener("pushNotificationReceived", (notification) => {
        announcePushReminder(
          notification.title || "ADOS reminder",
          notification.body || "You have a reminder.",
          notification.data?.taskId
        );
      }),
      PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
        const url = notification.data?.url;
        if (typeof url === "string") {
          try {
            const target = new URL(url, window.location.href);
            if (target.origin === window.location.origin) window.location.assign(target.toString());
          } catch (error) {
            console.error("Ignoring an invalid URL in an Android push notification.", error);
          }
        }
      })
    ]);
  }
  await nativeListenersPromise;
}

async function registerNativeToken() {
  getApiEndpoint("register-fcm-token");
  await addNativePushListeners();

  let permission = await PushNotifications.checkPermissions();
  if (permission.receive === "prompt") {
    permission = await PushNotifications.requestPermissions();
  }
  if (permission.receive !== "granted") {
    throw new Error("Allow notifications in Android settings to register this device.");
  }

  const tokenPromise = waitForNativeToken();
  try {
    const [, token] = await Promise.all([PushNotifications.register(), tokenPromise]);
    await callTokenApi("register-fcm-token", token, "android");
    pushRegistrationEnabled = true;
    return token;
  } catch (error) {
    nativeTokenWaiter?.reject(error);
    throw error;
  }
}

async function unregisterCurrentToken() {
  if (nativeApp) {
    if (activeNativeToken) {
      await callTokenApi("unregister-fcm-token", activeNativeToken, "android");
    }
    return;
  }

  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const messaging = await getWebMessaging();
  const token = await getToken(messaging, { vapidKey });
  if (token) await callTokenApi("unregister-fcm-token", token, "web");
}

async function registerIfPermissionAlreadyGranted() {
  if (nativeApp) {
    const permission = await PushNotifications.checkPermissions();
    if (permission.receive === "granted") {
      await registerNativeToken();
      await syncScheduledReminders();
      setStatus("Signed in and Android push registration is up to date.");
    }
    return;
  }

  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    await registerWebToken({ requestPermission: false });
    await syncScheduledReminders();
    setStatus("Signed in and browser push registration is up to date.");
  }
}

async function loginWithGoogle() {
  if (signInButton) signInButton.disabled = true;
  setStatus("Signing in with Google for push notifications…");
  try {
    const { user } = await FirebaseAuthentication.signInWithGoogle();
    updateAuthUi(user);
    announce("Google signed in", `Welcome${user.displayName ? `, ${user.displayName}` : ""}.`);
    try {
      await registerIfPermissionAlreadyGranted();
    } catch (error) {
      console.error("Could not register the existing notification permission.", error);
      setStatus(`Signed in. ${error.message || "Push registration could not be refreshed."}`);
    }
  } catch (error) {
    console.error("Firebase Google sign-in failed.", error);
    setStatus(error.message || "Google sign-in failed.");
  } finally {
    if (signInButton) signInButton.disabled = false;
  }
}

async function requestNotificationPermission() {
  if (enableButton) enableButton.disabled = true;
  setStatus("Requesting notification permission…");
  try {
    if (nativeApp) {
      const permission = await LocalNotifications.requestPermissions();
      if (permission.display !== "granted") throw new Error("Allow notifications in Android settings to enable reminders.");
      await PushNotifications.unregister();
      pushRegistrationEnabled = true;
      await enqueueReminderSync();
      const exact = await LocalNotifications.checkExactNotificationSetting();
      setStatus(exact.exact_alarm === "granted"
        ? "Reminders are scheduled on this Android device."
        : "Reminders are scheduled on this device, but Android may delay them. Enable exact alarms in Android settings.");
      announce("Notifications enabled", "Reminders are scheduled on this device.");
      return;
    }
    if (!await getSignedInUser()) {
      throw new Error("Sign in with Google before enabling reminders.");
    }
    const token = nativeApp
      ? await registerNativeToken()
      : await registerWebToken({ requestPermission: true });
    try {
      await syncScheduledReminders();
      setStatus(`This ${nativeApp ? "Android device" : "browser"} is registered for reminders.`);
    } catch (error) {
      console.error("Could not synchronize scheduled reminders.", error);
      setStatus(`Notifications are enabled, but reminders couldn’t be synchronized: ${error.message || "API request failed."}`);
    }
    announce("Notifications enabled", "This device can now receive ADOS reminders.");
    return token;
  } catch (error) {
    console.error("Could not register push notifications.", error);
    setStatus(error.message || "Could not enable push notifications.");
    return null;
  } finally {
    if (enableButton) enableButton.disabled = false;
  }
}

async function logoutGoogle() {
  if (signOutButton) signOutButton.disabled = true;
  setStatus("Removing this device’s notification registration…");
  let unregisterError = null;
  try {
    await unregisterCurrentToken();
  } catch (error) {
    unregisterError = error;
    console.error("Could not remove the push token before sign-out.", error);
  }

  try {
    await FirebaseAuthentication.signOut();
    pushRegistrationEnabled = false;
    activeNativeToken = "";
    updateAuthUi(null);
    if (unregisterError) {
      setStatus(`Signed out, but this device’s server registration could not be removed: ${unregisterError.message}`);
      announce("Google signed out", "Check the notification connection status.");
    } else {
      setStatus("Signed out and removed this device from push notifications.");
      announce("Google signed out", "This device was removed from push notifications.");
    }
  } catch (error) {
    console.error("Could not complete Firebase sign-out.", error);
    setStatus(error.message || "Could not complete sign-out.");
  } finally {
    if (signOutButton) signOutButton.disabled = false;
  }
}

async function restoreAuthState() {
  try {
    if (nativeApp) {
      updateAuthUi(null);
      const permission = await LocalNotifications.checkPermissions();
      if (permission.display === "granted") {
        await PushNotifications.unregister();
        pushRegistrationEnabled = true;
        await enqueueReminderSync();
        const exact = await LocalNotifications.checkExactNotificationSetting();
        setStatus(exact.exact_alarm === "granted"
          ? "Reminders are scheduled on this Android device."
          : "Reminders are scheduled on this device, but Android may delay them. Enable exact alarms in Android settings.");
      }
      return;
    }
    const user = await getSignedInUser();
    updateAuthUi(user);
    if (!user) return;

    if (nativeApp) {
      await addNativePushListeners();
      const permission = await PushNotifications.checkPermissions();
      if (permission.receive === "granted") {
        const tokenPromise = waitForNativeToken();
        await PushNotifications.register();
        const token = await tokenPromise;
        await callTokenApi("register-fcm-token", token, "android");
        pushRegistrationEnabled = true;
        await syncScheduledReminders();
        setStatus("Android push registration is up to date.");
      }
      return;
    }

    if (typeof Notification !== "undefined" && Notification.permission === "granted" && apiBaseUrl.trim()) {
      await registerWebToken({ requestPermission: false });
      await syncScheduledReminders();
      setStatus("Browser push registration is up to date.");
    }
  } catch (error) {
    console.error("Could not restore notification registration.", error);
    setStatus(error.message || "Could not restore notification registration.");
  }
}

signInButton?.addEventListener("click", () => void loginWithGoogle());
enableButton?.addEventListener("click", () => void requestNotificationPermission());
signOutButton?.addEventListener("click", () => void logoutGoogle());
window.addEventListener("ados:tasks-changed", queueReminderSync);

void restoreAuthState();

window.ADOSPushNotifications = Object.freeze({
  loginWithGoogle,
  logoutGoogle,
  requestNotificationPermission
});
window.loginWithGoogle = loginWithGoogle;
window.logoutGoogle = logoutGoogle;
window.requestNotificationPermission = requestNotificationPermission;
