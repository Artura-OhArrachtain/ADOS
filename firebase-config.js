import { getAnalytics, isSupported as isAnalyticsSupported } from "firebase/analytics";
import { getApp, getApps, initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getMessaging, isSupported as isMessagingSupported } from "firebase/messaging";
import { apiBaseUrl, firebaseConfig, vapidKey } from "./firebase-options.js";

export { apiBaseUrl, firebaseConfig, vapidKey };

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const firestore = getFirestore(app);

export async function getAnalyticsService() {
  if (!await isAnalyticsSupported()) return null;
  return getAnalytics(app);
}

export async function getMessagingService() {
  if (!await isMessagingSupported()) return null;
  return getMessaging(app);
}
