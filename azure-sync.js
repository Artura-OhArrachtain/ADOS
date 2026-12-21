import { Capacitor } from "@capacitor/core";
import { GenericOAuth2 } from "@capacitor-community/generic-oauth2";
import { InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-browser";
import { applyPending, captureChanges, mergeInitialTasks, recoverConflicts, TaskConflictError } from "./sync-journal.mjs";

const CLIENT_ID = "807f88b2-6637-47b0-8c7b-0b5bfc19f617";
const TENANT_ID = "8c8b6806-8fd0-4d14-9d1b-d75bd19db727";
const AUTHORITY_HOST = "adoscustomers.ciamlogin.com";
const AUTHORITY = `https://${AUTHORITY_HOST}/${TENANT_ID}`;
const SCOPE = `api://${CLIENT_ID}/access_as_user`;
const API_URL = "https://adosapikwm7bygfcajwe.azurewebsites.net/api/tasks";
const GOOGLE_SIGN_IN_URL = API_URL.replace(/\/tasks$/, "/google-signin");
const nativeApp = Capacitor.isNativePlatform();
const signInButton = document.querySelector("#sync-sign-in");
const googleNativeSignInButton = document.querySelector("#sync-google-native");
const googleIdentityButton = document.querySelector("#google-signin-button");
const signOutButton = document.querySelector("#sync-sign-out");
const syncButton = document.querySelector("#sync-now");
const recoverButton = document.querySelector("#sync-recover");
const statusElement = document.querySelector("#sync-status");
const store = window.ADOSAccountStore;
let msal;
let webAccount;
let nativeToken = "";
let nativeTokenExpires = 0;
let googleToken = "";
let googleTokenExpires = 0;
let googleSignInPending = false;
let authProvider = "entra";
let accountId = "";
let generation = 0;
let syncTimer;
let conflict = false;
let reconnectPromise;
let retryDelay = 5_000;
// No automatic sync runs before nextAttemptAt (backoff), or at all while blocked (needs the user).
let nextAttemptAt = 0;
let blocked = false;

class ReauthenticationRequired extends Error {}
class RetryableSyncError extends Error {}

function setStatus(message) {
  statusElement.textContent = message;
}

function showSignedIn(signedIn) {
  signInButton.hidden = signedIn;
  if (nativeApp) {
    googleNativeSignInButton.hidden = signedIn || !getGoogleClientId();
  } else {
    googleIdentityButton.hidden = signedIn || !getGoogleClientId();
  }
  signOutButton.hidden = !signedIn;
  syncButton.disabled = !signedIn;
}

function getGoogleClientId() {
  const configured = nativeApp
    ? [window.DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID, window.DAYLIGHT_GOOGLE_CLIENT_ID]
    : [window.DAYLIGHT_GOOGLE_CLIENT_ID];
  return configured.find((clientId) =>
    typeof clientId === "string" && clientId.trim() && !clientId.trim().startsWith("YOUR_")
  )?.trim() || "";
}

async function accessToken() {
  if (authProvider === "google") {
    if (!googleToken || Date.now() >= googleTokenExpires - 30_000) {
      throw new ReauthenticationRequired("Your Google session expired. Sign in again to sync.");
    }
    return googleToken;
  }
  if (nativeApp) {
    if (!nativeToken || Date.now() >= nativeTokenExpires) throw new ReauthenticationRequired("Your session expired. Sign in again to sync.");
    return nativeToken;
  }
  try {
    const result = await msal.acquireTokenSilent({ account: webAccount, scopes: [SCOPE] });
    return result.accessToken;
  } catch (error) {
    if (error instanceof InteractionRequiredAuthError) throw new ReauthenticationRequired("Your session needs attention. Sign in again to sync.");
    if (error?.errorCode === "network_error" || error?.errorCode === "no_network_connectivity") {
      throw new RetryableSyncError("The task sync sign-in server could not be reached.", { cause: error });
    }
    throw error;
  }
}

async function apiRequest(token, body) {
  let response;
  try {
    response = await fetch(API_URL, {
      method: body ? "POST" : "GET",
      headers: body
        ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
        : { Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store"
    });
  } catch (error) {
    if (error instanceof TypeError) throw new RetryableSyncError("The task sync server could not be reached.", { cause: error });
    throw error;
  }
  if (response.status === 429 || response.status >= 500) {
    throw new RetryableSyncError(`Task sync is temporarily unavailable (HTTP ${response.status}).`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (error instanceof TypeError) throw new RetryableSyncError("The task sync response was interrupted.", { cause: error });
    throw error;
  }
  if (!response.ok) {
    const message = payload.error || `Task sync failed (HTTP ${response.status}).`;
    // 409 is usually "busy, try again"; out-of-sequence is the one 409 that retrying cannot fix.
    if (response.status === 409 && payload.reason !== "out-of-sequence") throw new RetryableSyncError(message);
    throw new Error(message);
  }
  if (!Array.isArray(payload.tasks)) throw new Error("Task sync returned an invalid response.");
  return payload;
}

function nextBatch(deviceId, operations) {
  const batch = [];
  for (const operation of operations.slice(0, 100)) {
    const candidate = [...batch, operation];
    if (new TextEncoder().encode(JSON.stringify({ deviceId, operations: candidate })).length > 120_000) {
      if (!batch.length) throw new Error("A task is too large to synchronize.");
      break;
    }
    batch.push(operation);
  }
  return batch;
}

async function synchronize(recover = false) {
  if (!accountId || conflict && !recover) return;
  if (!navigator.locks) throw new Error("This browser cannot safely synchronize tasks across tabs.");
  const expectedAccount = accountId;
  const expectedGeneration = generation;
  await navigator.locks.request(`ados-task-sync-${expectedAccount}`, async () => {
    if (accountId !== expectedAccount || generation !== expectedGeneration) return;
    await store.flush();
    const request = await store.withLock(() => {
      const record = store.read(expectedAccount);
      record.journal = captureChanges(record.journal, record.tasks);
      store.write(record);
      return {
        deviceId: record.journal.deviceId,
        acknowledgedSequence: Number.isSafeInteger(record.journal.acknowledgedSequence)
          ? record.journal.acknowledgedSequence
          : Math.max(0, record.journal.sequence - record.journal.operations.length),
        batch: nextBatch(record.journal.deviceId, record.journal.operations)
      };
    });
    const token = await accessToken();
    const response = await apiRequest(token, {
      deviceId: request.deviceId,
      acknowledgedSequence: request.acknowledgedSequence,
      operations: request.batch
    });
    if (accountId !== expectedAccount || generation !== expectedGeneration) return;
    if (response.accountId !== expectedAccount) throw new RetryableSyncError("The signed-in account changed during synchronization.");
    await store.flush();
    await store.withLock(() => {
      if (accountId !== expectedAccount || generation !== expectedGeneration) return;
      const record = store.read(expectedAccount);
      if (record.journal.deviceId !== request.deviceId) throw new RetryableSyncError("The task sync journal changed during synchronization.");
      record.journal = captureChanges(record.journal, record.tasks);
      if (response.resetRequired) {
        record.tasks = mergeInitialTasks(response.tasks, record.tasks, () => crypto.randomUUID());
        record.journal = captureChanges({
          deviceId: crypto.randomUUID(),
          sequence: 0,
          acknowledgedSequence: 0,
          operations: [],
          snapshot: structuredClone(response.tasks)
        }, record.tasks);
        store.write(record, true);
        setStatus("This device was inactive for over 90 days. Its changes were preserved and are syncing again.");
        return;
      }
      let conflicts = [];
      if (!Number.isSafeInteger(response.sequence) || response.sequence < request.acknowledgedSequence ||
          response.sequence < (request.batch.at(-1)?.sequence || 0) || response.sequence > record.journal.sequence ||
          !Array.isArray(response.conflicts) || response.conflicts.some((id) => typeof id !== "string")) {
        throw new Error("Task sync returned an invalid acknowledgement.");
      }
      conflicts = response.conflicts;
      if (conflicts.length && !recover) {
        store.write(record);
        conflict = true;
        recoverButton.hidden = false;
        throw new Error("A task conflicts with another device. Select Keep both versions to preserve your local copy and resume syncing.");
      }
      record.journal.operations = record.journal.operations.filter((operation) => operation.sequence > response.sequence);
      record.journal.acknowledgedSequence = response.sequence;
      let updatedTasks;
      try {
        updatedTasks = recover
          ? recoverConflicts(response.tasks, record.tasks, record.journal.operations, conflicts, () => crypto.randomUUID())
          : applyPending(response.tasks, record.journal.operations);
      } catch (error) {
        if (!(error instanceof TaskConflictError)) throw error;
        conflict = true;
        recoverButton.hidden = false;
        throw new Error("A task conflicts with another device. Select Keep both versions to preserve your local copy and resume syncing.");
      }
      const changed = JSON.stringify(updatedTasks) !== JSON.stringify(record.tasks);
      record.tasks = updatedTasks;
      if (recover) {
        record.journal = captureChanges({
          deviceId: crypto.randomUUID(),
          sequence: 0,
          acknowledgedSequence: 0,
          operations: [],
          snapshot: structuredClone(response.tasks)
        }, record.tasks);
        conflict = false;
        recoverButton.hidden = true;
      } else {
        record.journal.snapshot = structuredClone(record.tasks);
      }
      store.write(record, changed);
      setStatus(record.journal.operations.length ? "Syncing remaining task changes…" : "Tasks are synchronized.");
      if (record.journal.operations.length) scheduleSync(0);
    });
  });
}

function canReconnect() {
  if (authProvider === "google") return !!googleToken && Date.now() < googleTokenExpires - 30_000;
  return nativeApp ? !!nativeToken : !!webAccount;
}

function syncFailed(error, expectedAccount, expectedGeneration) {
  console.error("Task synchronization failed.", error);
  if (accountId !== expectedAccount || generation !== expectedGeneration) return;
  if (error instanceof ReauthenticationRequired) {
    accountId = "";
    generation += 1;
    nativeToken = "";
    googleToken = "";
    googleTokenExpires = 0;
    authProvider = "entra";
    webAccount = null;
    showSignedIn(false);
  }
  const retryable = error instanceof RetryableSyncError;
  // Anything not retryable, not a sign-out and not a task conflict (which has its own button) needs the user.
  if (!retryable && !(error instanceof ReauthenticationRequired) && !conflict) blocked = true;
  setStatus(`${error.message || "Task synchronization failed."} Your tasks remain on this device.${
    retryable ? " Retrying automatically." : blocked ? " Sync is paused until you select Sync now." : ""}`);
  if (retryable) {
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, 60_000);
    nextAttemptAt = Date.now() + delay;
    scheduleSync(delay);
  }
}

function syncSucceeded() {
  retryDelay = 5_000;
  nextAttemptAt = 0;
  blocked = false;
}

function retryNow() {
  blocked = false;
  nextAttemptAt = 0;
  scheduleSync(0);
}

function scheduleSync(delay = 800) {
  if (conflict || blocked || (!accountId && !canReconnect())) return;
  delay = Math.max(delay, nextAttemptAt - Date.now());
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (!accountId) {
      if (reconnectPromise || !canReconnect()) return;
      const attempt = connect();
      reconnectPromise = attempt;
      const expectedGeneration = generation;
      void attempt.catch((error) => syncFailed(error, "", expectedGeneration))
        .finally(() => { if (reconnectPromise === attempt) reconnectPromise = null; });
      return;
    }
    const expectedAccount = accountId;
    const expectedGeneration = generation;
    void synchronize().then(() => { if (generation === expectedGeneration) syncSucceeded(); })
      .catch((error) => syncFailed(error, expectedAccount, expectedGeneration));
  }, delay);
}

async function connect(expectedGoogleAccount = "") {
  const expectedGeneration = ++generation;
  setStatus("Connecting to task sync…");
  const token = await accessToken();
  const remote = await apiRequest(token);
  if (generation !== expectedGeneration) return;
  const validGoogleAccount = typeof remote.accountId === "string" &&
    /^google-[A-Za-z0-9_-]{1,128}$/.test(remote.accountId);
  const validEntraAccount = typeof remote.accountId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(remote.accountId);
  if (authProvider === "google" ? !validGoogleAccount : !validEntraAccount) {
    throw new Error("Task sync returned an invalid account identifier.");
  }
  if (expectedGoogleAccount && remote.accountId !== expectedGoogleAccount) {
    throw new Error("Google sign-in returned a different account than task sync.");
  }
  window.ADOSBrowserReminders?.beforeAccountSwitch(remote.accountId);
  await store.flush();
  await store.withLock(() => {
    if (generation !== expectedGeneration) return;
    let record = store.read(remote.accountId);
    if (!record) {
      const local = store.activeAccountId() ? [] : store.localTasks();
      record = {
        accountId: remote.accountId,
        tasks: mergeInitialTasks(remote.tasks, local),
        journal: {
          deviceId: crypto.randomUUID(),
          sequence: 0,
          acknowledgedSequence: 0,
          operations: [],
          snapshot: structuredClone(remote.tasks)
        }
      };
    }
    store.activate(record);
  });
  if (generation !== expectedGeneration) return;
  accountId = remote.accountId;
  syncSucceeded();
  conflict = false;
  recoverButton.hidden = true;
  showSignedIn(true);
  window.dispatchEvent(new Event("ados:sync-auth-changed"));
  scheduleSync(0);
}

async function signIn() {
  signInButton.disabled = true;
  setStatus("Signing in…");
  try {
    if (nativeApp) {
      const result = await GenericOAuth2.authenticate({
        appId: CLIENT_ID,
        authorizationBaseUrl: `${AUTHORITY}/oauth2/v2.0/authorize`,
        accessTokenEndpoint: `${AUTHORITY}/oauth2/v2.0/token`,
        responseType: "code",
        redirectUrl: "com.ados.organizer://oauth/callback",
        scope: `openid profile ${SCOPE}`,
        pkceEnabled: true
      });
      if (typeof result.access_token !== "string" || !Number.isFinite(result.access_token_response?.expires_at)) {
        throw new Error("Azure did not return a usable access token.");
      }
      nativeToken = result.access_token;
      nativeTokenExpires = result.access_token_response.expires_at - 60_000;
      authProvider = "entra";
      await connect();
    } else {
      authProvider = "entra";
      await msal.loginRedirect({ scopes: [SCOPE], prompt: "select_account" });
    }
  } catch (error) {
    console.error("Azure sign-in failed.", error);
    setStatus(`${error.message || "Azure sign-in failed."}${error instanceof RetryableSyncError && canReconnect() ? " Retrying automatically." : ""}`);
    if (error instanceof RetryableSyncError) {
      nextAttemptAt = Date.now() + retryDelay;
      scheduleSync(retryDelay);
    }
  } finally {
    signInButton.disabled = false;
  }
}

function googleTokenExpiry(idToken) {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Google returned an invalid ID token.");
  let claims;
  try {
    const encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/")
      .padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    claims = JSON.parse(decodeURIComponent(atob(encoded).split("").map((character) =>
      `%${character.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")));
  } catch {
    throw new Error("Google returned an invalid ID token.");
  }
  if (!claims || typeof claims !== "object" || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now()) {
    throw new Error("Google returned an expired ID token.");
  }
  return claims.exp * 1000;
}

async function signInWithGoogleToken(idToken) {
  if (googleSignInPending) return;
  googleSignInPending = true;
  try {
    if (typeof idToken !== "string" || !idToken) throw new Error("Google did not provide an ID token.");
    const expiresAt = googleTokenExpiry(idToken);
    setStatus("Verifying your Google sign-in…");
    const response = await fetch(GOOGLE_SIGN_IN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
      cache: "no-store"
    });
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error(`Google sign-in returned an invalid response (HTTP ${response.status}).`);
    }
    if (!response.ok) throw new Error(payload.error || `Google sign-in failed (HTTP ${response.status}).`);
    if (typeof payload.accountId !== "string" || !/^google-[A-Za-z0-9_-]{1,128}$/.test(payload.accountId)) {
      throw new Error("Google sign-in returned an invalid account.");
    }

    googleToken = idToken;
    googleTokenExpires = expiresAt;
    authProvider = "google";
    nativeToken = "";
    nativeTokenExpires = 0;
    webAccount = null;
    await connect(payload.accountId);
  } finally {
    googleSignInPending = false;
  }
}

function handleGoogleSignInError(error) {
  console.error("Google task sign-in failed.", error);
  setStatus(`${error.message || "Google sign-in failed."} Your tasks remain on this device.`);
}

function configureGoogleSignIn() {
  const clientId = getGoogleClientId();
  if (!clientId) {
    googleNativeSignInButton.hidden = true;
    googleIdentityButton.hidden = true;
    return;
  }
  if (nativeApp) {
    googleNativeSignInButton.hidden = false;
    return;
  }

  const renderButton = () => {
    const googleIdentity = window.google?.accounts?.id;
    if (!googleIdentity) {
      setStatus("Google sign-in could not initialize. Check your connection and try again.");
      return;
    }
    googleIdentity.initialize({
      client_id: clientId,
      callback: (credential) => {
        void signInWithGoogleToken(credential.credential).catch(handleGoogleSignInError);
      }
    });
    googleIdentityButton.hidden = false;
    googleIdentity.renderButton(googleIdentityButton, {
      theme: "outline",
      size: "large",
      text: "signin_with",
      shape: "rectangular",
      width: 240
    });
  };
  if (window.google?.accounts?.id) renderButton();
  else {
    const script = document.querySelector("#google-identity-services");
    if (!script) {
      setStatus("Google sign-in could not load. Use email sign-in or try again later.");
      return;
    }
    script.addEventListener("load", renderButton, { once: true });
    script.addEventListener("error", () => {
      setStatus("Google sign-in could not load. Use email sign-in or try again later.");
    }, { once: true });
  }
}

async function signOut() {
  try {
    await window.ADOSBrowserReminders?.beforeSignOut();
  } catch (error) {
    console.error("Could not remove browser reminders before sign-out.", error);
    setStatus(`Could not sign out safely: ${error.message}`);
    return;
  }
  generation += 1;
  accountId = "";
  nativeToken = "";
  nativeTokenExpires = 0;
  googleToken = "";
  googleTokenExpires = 0;
  authProvider = "entra";
  const signedOutAccount = webAccount;
  webAccount = null;
  conflict = false;
  syncSucceeded();
  recoverButton.hidden = true;
  clearTimeout(syncTimer);
  showSignedIn(false);
  window.dispatchEvent(new Event("ados:sync-auth-changed"));
  try {
    if (!nativeApp && signedOutAccount) await msal.clearCache({ account: signedOutAccount });
    setStatus("Signed out on this device. Your tasks remain here.");
  } catch (error) {
    console.error("Could not clear the Azure sign-in.", error);
    setStatus(`Could not clear the sign-in: ${error.message}`);
  }
}

async function initialize() {
  try {
    if (nativeApp) {
      showSignedIn(false);
      setStatus("Sign in to sync tasks. Your tasks remain on this device.");
      return;
    }
    msal = new PublicClientApplication({
      auth: {
        clientId: CLIENT_ID,
        authority: AUTHORITY,
        knownAuthorities: [AUTHORITY_HOST],
        redirectUri: `${window.location.origin}/`,
        navigateToLoginRequestUrl: false
      },
      cache: { cacheLocation: "localStorage" }
    });
    await msal.initialize();
    const result = await msal.handleRedirectPromise();
    webAccount = result?.account || msal.getAllAccounts()[0] || null;
    if (webAccount) await connect();
    else {
      showSignedIn(false);
      setStatus("Sign in to sync tasks. Your tasks remain on this device.");
    }
  } catch (error) {
    console.error("Could not restore Azure task sync.", error);
    showSignedIn(false);
    setStatus(`${error.message || "Could not restore Azure task sync."}${error instanceof RetryableSyncError && canReconnect() ? " Retrying automatically." : ""}`);
    if (error instanceof RetryableSyncError) {
      nextAttemptAt = Date.now() + retryDelay;
      scheduleSync(retryDelay);
    }
  }
}

signInButton.addEventListener("click", () => void signIn());
googleNativeSignInButton.addEventListener("click", async () => {
  googleNativeSignInButton.disabled = true;
  setStatus("Opening Google sign-in…");
  try {
    const idToken = await window.ADOSGoogleIdentity.signIn();
    await signInWithGoogleToken(idToken);
  } catch (error) {
    handleGoogleSignInError(error);
  } finally {
    googleNativeSignInButton.disabled = false;
  }
});
signOutButton.addEventListener("click", () => void signOut());
syncButton.addEventListener("click", () => retryNow());
recoverButton.addEventListener("click", () => {
  recoverButton.disabled = true;
  void synchronize(true).catch((error) => {
    console.error("Could not recover task conflicts.", error);
    setStatus(`${error.message || "Could not recover task conflicts."} Your tasks remain on this device.`);
  }).finally(() => { recoverButton.disabled = false; });
});
window.addEventListener("ados:tasks-changed", () => scheduleSync());
window.addEventListener("online", () => scheduleSync(0));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) scheduleSync(0);
});
window.setInterval(() => scheduleSync(0), 60_000);
window.ADOSAzureSync = Object.freeze({
  accountId: () => accountId,
  accessToken
});
configureGoogleSignIn();
void initialize();
