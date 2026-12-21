"use strict";

const { app } = require("@azure/functions");
const { CosmosClient } = require("@azure/cosmos");
const { DefaultAzureCredential } = require("@azure/identity");
const { SyncError } = require("./task-state");
const { createTaskStore } = require("./task-store");
const { createWebPushStore } = require("./web-push-store");
const { createAssistantStore } = require("./assistant-store");
const { publicSearch } = require("./public-search");
const { verifyAccessToken } = require("./auth");
const { verifyGoogleIdToken } = require("./google-auth");
const webPush = require("web-push");

let store;
let verifier;
let pushStore;
let assistantStore;

function getStore() {
  if (!store) {
    const endpoint = process.env.COSMOS_ENDPOINT;
    if (!endpoint) throw new Error("COSMOS_ENDPOINT is not configured.");
    const client = new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
    store = createTaskStore(client.database("ados").container("task-state"));
  }
  return store;
}

function getPushStore() {
  if (!pushStore) {
    const endpoint = process.env.COSMOS_ENDPOINT;
    if (!endpoint) throw new Error("COSMOS_ENDPOINT is not configured.");
    const client = new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
    pushStore = createWebPushStore(client.database("ados").container("task-state"));
  }
  return pushStore;
}

function getAssistantStore() {
  if (!assistantStore) {
    const endpoint = process.env.COSMOS_ENDPOINT;
    if (!endpoint) throw new Error("COSMOS_ENDPOINT is not configured.");
    const client = new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
    assistantStore = createAssistantStore(client.database("ados").container("task-state"));
  }
  return assistantStore;
}

async function authenticate(request) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match) throw new SyncError(401, "Sign in to synchronize tasks.");
  if (match[1].length > 16_384) throw new SyncError(401, "Your sign-in has expired or is invalid.");

  let issuer;
  try {
    const parts = match[1].split(".");
    issuer = parts.length === 3 ? JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).iss : "";
  } catch {
    issuer = "";
  }
  if (issuer === "accounts.google.com" || issuer === "https://accounts.google.com") {
    if (!process.env.GOOGLE_CLIENT_ID) throw new Error("Google identity is not configured.");
    try {
      return (await verifyGoogleIdToken(match[1])).accountId;
    } catch {
      throw new SyncError(401, "Your Google sign-in has expired or is invalid.");
    }
  }

  const tenant = process.env.ENTRA_TENANT_ID;
  const audience = process.env.ENTRA_API_AUDIENCE;
  const authority = process.env.ENTRA_AUTHORITY_HOST;
  if (!tenant || !audience || !authority) throw new Error("Azure identity is not configured.");
  const jose = await import("jose");
  if (!verifier) {
    const url = new URL(`/${tenant}/discovery/v2.0/keys`, `https://${authority}`);
    verifier = jose.createRemoteJWKSet(url);
  }
  return verifyAccessToken(match[1], { tenant, audience }, verifier);
}

async function handler(request, context) {
  try {
    const userId = await authenticate(request);
    const taskStore = getStore();
    if (request.method === "GET") return { jsonBody: { accountId: userId, ...await taskStore.read(userId) } };
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 128_000) throw new SyncError(413, "Task sync request is too large.");
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new SyncError(400, "Task sync request must be valid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["deviceId", "operations", "acknowledgedSequence"].includes(key))) {
      throw new SyncError(400, "Invalid task sync request.");
    }
    return {
      jsonBody: await taskStore.apply(userId, body.deviceId, body.operations, {
        acknowledgedSequence: body.acknowledgedSequence
      })
    };
  } catch (error) {
    if (error instanceof SyncError) {
      return { status: error.status, jsonBody: { error: error.message, ...(error.reason ? { reason: error.reason } : {}) } };
    }
    context.error("Task synchronization failed.", error);
    return { status: 500, jsonBody: { error: "Task synchronization failed. Your tasks remain on this device." } };
  }
}

app.http("tasks", {
  route: "tasks",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler
});

app.http("taskArchive", {
  route: "tasks/archive",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const userId = await authenticate(request);
      const taskStore = getStore();
      if (request.method === "GET") {
        const url = new URL(request.url);
        const continuationToken = url.searchParams.get("continuationToken") || "";
        if (url.searchParams.size > (continuationToken ? 1 : 0) || continuationToken.length > 10_000) {
          throw new SyncError(400, "Invalid task archive page request.");
        }
        return { jsonBody: await taskStore.readArchive(userId, continuationToken) };
      }

      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > 5000) throw new SyncError(413, "Task archive request is too large.");
      let body;
      try {
        body = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError(400, "Task archive request must be valid JSON.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some((key) => !["action", "id"].includes(key)) ||
          !["restore", "delete"].includes(body.action) || typeof body.id !== "string") {
        throw new SyncError(400, "Invalid archived task request.");
      }
      const result = body.action === "restore"
        ? await taskStore.restoreArchived(userId, body.id)
        : await taskStore.deleteArchived(userId, body.id);
      return { jsonBody: result };
    } catch (error) {
      if (error instanceof SyncError) {
        return { status: error.status, jsonBody: { error: error.message } };
      }
      context.error("Task archive request failed.", error);
      return { status: 500, jsonBody: { error: "Task archive request failed. Please try again." } };
    }
  }
});

async function assistantHandler(request, context) {
  try {
    const userId = await authenticate(request);
    const assistant = getAssistantStore();
    if (request.method === "GET") return { jsonBody: { items: await assistant.read(userId) } };
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 130_000) throw new SyncError(413, "Assistant request is too large.");
    let operation;
    try {
      operation = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new SyncError(400, "Assistant request must be valid JSON.");
    }
    return { jsonBody: { items: await assistant.apply(userId, operation) } };
  } catch (error) {
    if (error instanceof SyncError) return { status: error.status, jsonBody: { error: error.message } };
    context.error("Assistant storage failed.", error);
    return { status: 500, jsonBody: { error: "Assistant storage failed. Please try again." } };
  }
}

app.http("assistant", {
  route: "assistant",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: assistantHandler
});

app.http("assistantNotebooks", {
  route: "assistant/notebooks",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const userId = await authenticate(request);
      const assistant = getAssistantStore();
      if (request.method === "GET") return { jsonBody: { notebooks: await assistant.readNotebooks(userId) } };
      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > 130_000) throw new SyncError(413, "Notebook request is too large.");
      let operation;
      try {
        operation = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError(400, "Notebook request must be valid JSON.");
      }
      return { jsonBody: { notebooks: await assistant.applyNotebook(userId, operation) } };
    } catch (error) {
      if (error instanceof SyncError) {
        return { status: error.status, jsonBody: { error: error.message, ...(error.reason ? { reason: error.reason } : {}) } };
      }
      context.error("Notebook storage failed.", error);
      return { status: 500, jsonBody: { error: "Notebook storage failed. Please try again." } };
    }
  }
});

app.http("assistantHistory", {
  route: "assistant/history",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const userId = await authenticate(request);
      const assistant = getAssistantStore();
      if (request.method === "GET") return { jsonBody: { history: await assistant.readHistory(userId) } };
      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > 130_000) throw new SyncError(413, "History request is too large.");
      let operation;
      try {
        operation = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError(400, "History request must be valid JSON.");
      }
      return { jsonBody: { history: await assistant.applyHistory(userId, operation) } };
    } catch (error) {
      if (error instanceof SyncError) return { status: error.status, jsonBody: { error: error.message } };
      context.error("History storage failed.", error);
      return { status: 500, jsonBody: { error: "History storage failed. Please try again." } };
    }
  }
});

app.http("assistantBackup", {
  route: "assistant/backup",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      const userId = await authenticate(request);
      const assistant = getAssistantStore();
      if (request.method === "GET") return { jsonBody: await assistant.readBackup(userId) };
      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > 1_000_000) throw new SyncError(413, "Pal backup is too large.");
      let backup;
      try {
        backup = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError(400, "Pal backup must be valid JSON.");
      }
      return { jsonBody: await assistant.mergeBackup(userId, backup) };
    } catch (error) {
      if (error instanceof SyncError) return { status: error.status, jsonBody: { error: error.message } };
      context.error("Pal backup failed.", error);
      return { status: 500, jsonBody: { error: "Pal backup failed. Please try again." } };
    }
  }
});

app.http("publicSearch", {
  route: "assistant/public-search",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await authenticate(request);
      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > 5000) throw new SyncError(413, "Public search request is too large.");
      let body;
      try {
        body = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError(400, "Public search request must be valid JSON.");
      }
      return { jsonBody: await publicSearch(body, process.env.GROQ_API_KEY) };
    } catch (error) {
      if (error instanceof SyncError) return { status: error.status, jsonBody: { error: error.message } };
      context.error("Public search failed.", error.message);
      return { status: 502, jsonBody: { error: "Public search is unavailable. Please try again later." } };
    }
  }
});

async function remindersHandler(request, context) {
  try {
    const userId = await authenticate(request);
    if (request.method === "GET") {
      if (!process.env.WEB_PUSH_PUBLIC_KEY) throw new Error("Web Push is not configured.");
      return { jsonBody: { publicKey: process.env.WEB_PUSH_PUBLIC_KEY } };
    }
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 128_000) throw new SyncError(413, "Reminder request is too large.");
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new SyncError(400, "Reminder request must be valid JSON.");
    }
    await getPushStore().update(userId, body);
    return { status: 204 };
  } catch (error) {
    if (error instanceof SyncError) return { status: error.status, jsonBody: { error: error.message } };
    context.error("Reminder registration failed.", error);
    return { status: 500, jsonBody: { error: "Reminder registration failed." } };
  }
}

app.http("reminders", {
  route: "reminders",
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  handler: remindersHandler
});

// Google Sign-in endpoint using Google Identity Services (GIS)
// Expects JSON body: { idToken: "credential from GIS" }
// Returns user claims scoped for ADOS notebooks/pal sessions
app.http("googleSignIn", {
  route: "google-signin",
  methods: ["POST"],
  authLevel: "anonymous",
  async handler(request, context) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 16_384) {
      return { status: 413, jsonBody: { error: "Google sign-in request is too large." } };
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { status: 400, jsonBody: { error: "Invalid JSON body." } };
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "idToken")) {
      return { status: 400, jsonBody: { error: "Invalid Google sign-in request." } };
    }
    if (typeof body.idToken !== "string" || !body.idToken) {
      return { status: 400, jsonBody: { error: "Missing Google ID token." } };
    }
    if (!process.env.GOOGLE_CLIENT_ID) {
      context.error("Google sign-in is not configured.");
      return { status: 500, jsonBody: { error: "Google sign-in is not configured." } };
    }

    let userClaims;
    try {
      userClaims = await verifyGoogleIdToken(body.idToken);
    } catch (error) {
      context.error("Google ID token verification failed.", error);
      return { status: 401, jsonBody: { error: "Google sign-in failed. Check the account and try again." } };
    }

    const palSessionId = `ados-${userClaims.userId}-default`;
    return {
      jsonBody: {
        userId: userClaims.userId,
        accountId: userClaims.accountId,
        email: userClaims.email,
        name: userClaims.name,
        palSessionId,
        scope: palSessionId
      }
    };
  }
});

app.timer("sendReminders", {
  schedule: "0 * * * * *",
  handler: async (_timer, context) => {
    const { WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey, WEB_PUSH_SUBJECT: subject } = process.env;
    if (!publicKey || !privateKey || !subject) throw new Error("Web Push is not configured.");
    webPush.setVapidDetails(subject, publicKey, privateKey);
    const reminders = getPushStore();
    for await (const userId of reminders.users()) {
      try {
        for (let count = 0; count < 50; count += 1) {
          const item = await reminders.claim(userId, Date.now());
          if (!item) break;
          if (!await reminders.isCurrent(userId, item)) continue;
          try {
            await webPush.sendNotification(item.subscription, JSON.stringify({
              title: "ADOS reminder",
              body: item.reminder.title,
              taskId: item.reminder.id
            }), { TTL: 300, timeout: 15_000 });
            await reminders.settle(userId, item, "sent");
          } catch (error) {
            const isPermanent = [400, 401, 403, 404, 410, 413].includes(error.statusCode);
            const isTransient = [429, 500, 502, 503, 504].includes(error.statusCode);
            if (isPermanent) {
              await reminders.settle(userId, item, "expired");
            } else if (isTransient) {
              await reminders.settle(userId, item, "retry");
            } else {
              await reminders.settle(userId, item, "retry");
            }
            if (isPermanent || isTransient) {
              context.error("Web Push delivery failed.", { statusCode: error.statusCode });
              break;
            }
          }
        }
      } catch (error) {
        context.error("Could not process reminder schedule.", error);
      }
    }
  }
});
