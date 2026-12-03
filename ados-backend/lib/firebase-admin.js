"use strict";

const fs = require("node:fs");
const {
  applicationDefault,
  cert,
  getApps,
  initializeApp
} = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

let adminApp;

function getAdminApp() {
  if (adminApp) return adminApp;
  const existingApps = getApps();
  if (existingApps.length) {
    adminApp = existingApps[0];
    return adminApp;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || undefined;
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

  if (serviceAccountJson) {
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(serviceAccountJson);
    } catch {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON.");
    }
    adminApp = initializeApp({ credential: cert(serviceAccount), projectId });
  } else if (serviceAccountPath) {
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));
    } catch {
      throw new Error("Could not read the Firebase service-account file.");
    }
    adminApp = initializeApp({ credential: cert(serviceAccount), projectId });
  } else {
    adminApp = initializeApp({ credential: applicationDefault(), projectId });
  }
  return adminApp;
}

function getAdminServices() {
  const app = getAdminApp();
  return {
    auth: getAuth(app),
    db: getFirestore(app),
    messaging: getMessaging(app)
  };
}

module.exports = { FieldValue, getAdminServices };
