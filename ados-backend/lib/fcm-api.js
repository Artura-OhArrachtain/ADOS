"use strict";

const { createHash } = require("node:crypto");
const { FieldValue, getAdminServices } = require("./firebase-admin");

const DEFAULT_ALLOWED_ORIGINS = [
  "https://ados-bc339.web.app",
  "https://ados-fmdx.netlify.app",
  "http://127.0.0.1:8000",
  "http://localhost:8000",
  "https://localhost",
  "capacitor://localhost"
];

const INVALID_AUTH_CODES = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/invalid-id-token",
  "auth/user-disabled"
]);

function applyCors(req, res) {
  const origin = req.headers.origin;
  const configuredOrigins = process.env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(",");
  const allowedOrigins = [...configuredOrigins.split(","), process.env.CORS_ORIGIN]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());

  res.setHeader("Vary", "Origin");
  if (!origin) return true;
  if (!allowedOrigins.includes(origin)) return false;

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  return true;
}

function validateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { token, platform, deviceId } = body;
  if (
    typeof token !== "string" ||
    token.length < 20 ||
    token.length > 4096 ||
    token.trim() !== token ||
    !["web", "android"].includes(platform) ||
    typeof deviceId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId)
  ) {
    return null;
  }
  return { token, platform, deviceId };
}

function tokenDocumentId(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function authenticate(req, res) {
  const authorization = req.headers.authorization || "";
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match) {
    res.status(401).json({ error: "Firebase authentication is required." });
    return null;
  }

  try {
    const { auth } = getAdminServices();
    const decodedToken = await auth.verifyIdToken(match[1], true);
    return decodedToken.uid;
  } catch (error) {
    if (INVALID_AUTH_CODES.has(error.code)) {
      res.status(401).json({ error: "Firebase authentication is invalid or expired." });
      return null;
    }
    console.error("Firebase ID-token verification failed.", error.code || "unknown");
    res.status(500).json({ error: "Authentication service is temporarily unavailable." });
    return null;
  }
}

async function handleTokenRequest(req, res, operation) {
  if (!applyCors(req, res)) {
    res.status(403).json({ error: "This app origin is not allowed." });
    return;
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({ error: "Use POST for this endpoint." });
    return;
  }

  const registration = validateBody(req.body);
  if (!registration) {
    res.status(400).json({ error: "A valid FCM token and platform are required." });
    return;
  }

  const uid = await authenticate(req, res);
  if (!uid) return;

  try {
    const { db } = getAdminServices();
    const tokenRef = db.collection("fcm_tokens").doc(tokenDocumentId(registration.token));

    if (operation === "register") {
      await db.runTransaction(async (transaction) => {
        const existing = await transaction.get(tokenRef);
        transaction.set(tokenRef, {
          token: registration.token,
          uid,
          platform: registration.platform,
          deviceId: registration.deviceId,
          createdAt: existing.exists
            ? existing.data().createdAt
            : FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
      });
      res.status(200).json({ success: true });
      return;
    }

    const userTokens = await db.collection("fcm_tokens").where("uid", "==", uid).get();
    const tokensToDelete = userTokens.docs.filter((doc) =>
      doc.id === tokenDocumentId(registration.token) ||
      doc.data().deviceId === registration.deviceId
    );
    const reminders = await db.collection("scheduled_reminders").where("uid", "==", uid).get();
    const remindersToDelete = reminders.docs.filter((doc) =>
      doc.data().deviceId === registration.deviceId
    );

    for (const documents of [tokensToDelete, remindersToDelete]) {
      for (let offset = 0; offset < documents.length; offset += 400) {
        const batch = db.batch();
        for (const document of documents.slice(offset, offset + 400)) {
          batch.delete(document.ref);
        }
        await batch.commit();
      }
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error("Could not update the FCM registration.", error.code || "unknown");
    res.status(500).json({ error: "Could not update this notification registration." });
  }
}

module.exports = {
  registerToken: (req, res) => handleTokenRequest(req, res, "register"),
  unregisterToken: (req, res) => handleTokenRequest(req, res, "unregister"),
  applyCors,
  authenticate,
  tokenDocumentId,
  validateBody
};
