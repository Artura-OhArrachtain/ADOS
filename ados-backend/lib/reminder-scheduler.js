"use strict";

const { FieldValue, Timestamp } = require("firebase-admin/firestore");

const MAX_DUE_REMINDERS_PER_RUN = 20;
const MAX_ATTEMPTS = 5;
const INVALID_TOKEN_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered"
]);

function toDate(value) {
  if (value instanceof Date) return value;
  return typeof value?.toDate === "function" ? value.toDate() : null;
}

async function claimReminder(db, ref, now) {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;

    const reminder = snapshot.data();
    const runAt = toDate(reminder.runAt);
    const leaseUntil = toDate(reminder.leaseUntil);
    if (
      !runAt ||
      runAt > now ||
      !["pending", "sending"].includes(reminder.status) ||
      (reminder.status === "sending" && leaseUntil && leaseUntil > now)
    ) {
      return null;
    }

    const attempts = (reminder.attempts || 0) + 1;
    transaction.update(ref, {
      status: "sending",
      attempts,
      leaseUntil: Timestamp.fromDate(new Date(now.getTime() + 60_000)),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { ...reminder, attempts };
  });
}

async function retryOrDeleteReminder(ref, reminder, now) {
  if (reminder.attempts >= MAX_ATTEMPTS) {
    await ref.delete();
    return "failed";
  }

  const retryMinutes = Math.min(5 * (2 ** (reminder.attempts - 1)), 60);
  await ref.update({
    status: "pending",
    runAt: Timestamp.fromDate(new Date(now.getTime() + retryMinutes * 60_000)),
    leaseUntil: null,
    lastError: reminder.lastError || "fcm-send-failed",
    updatedAt: FieldValue.serverTimestamp()
  });
  return "retried";
}

async function removeInvalidTokens(tokenDocs, results) {
  const deletions = [];
  for (let index = 0; index < results.length; index += 1) {
    const code = results[index].error?.code;
    const tokenDoc = tokenDocs[index];
    if (!tokenDoc || !INVALID_TOKEN_CODES.has(code)) continue;
    const current = await tokenDoc.ref.get();
    if (
      current.exists &&
      current.data().uid === tokenDoc.data().uid &&
      current.data().token === tokenDoc.data().token
    ) {
      deletions.push(tokenDoc.ref.delete());
    }
  }
  await Promise.all(deletions);
}

async function deliverReminder({ db, messaging, ref, now, tokenCache }) {
  const reminder = await claimReminder(db, ref, now);
  if (!reminder) return "skipped";

  const cacheKey = `${reminder.uid}\0${reminder.deviceId}`;
  if (!tokenCache.has(cacheKey)) {
    tokenCache.set(cacheKey, db.collection("fcm_tokens")
      .where("uid", "==", reminder.uid)
      .get());
  }
  const tokenSnapshot = await tokenCache.get(cacheKey);
  const tokenDocs = tokenSnapshot.docs.filter((doc) => doc.data().deviceId === reminder.deviceId);
  if (!tokenDocs.length) {
    await ref.delete();
    return "skipped";
  }

  const allResponses = [];
  try {
    for (let offset = 0; offset < tokenDocs.length; offset += 500) {
      const batch = tokenDocs.slice(offset, offset + 500);
      const result = await messaging.sendEachForMulticast({
        tokens: batch.map((doc) => doc.data().token),
        notification: {
          title: "ADOS reminder",
          body: reminder.title
        },
        data: {
          kind: "task-reminder",
          taskId: reminder.taskId
        }
      });
      allResponses.push(...result.responses);
      await removeInvalidTokens(batch, result.responses);
    }

    if (allResponses.some((response) => response.success)) {
      await ref.delete();
      return "sent";
    }
  } catch (error) {
    reminder.lastError = error.code || "fcm-send-failed";
  }

  return retryOrDeleteReminder(ref, reminder, now);
}

async function sendDueReminders({
  db,
  messaging,
  now = new Date(),
  limit = MAX_DUE_REMINDERS_PER_RUN
}) {
  const dueSnapshot = await db.collection("scheduled_reminders")
    .where("runAt", "<=", Timestamp.fromDate(now))
    .orderBy("runAt")
    .limit(limit)
    .get();

  const summary = { sent: 0, skipped: 0, retried: 0, failed: 0 };
  const tokenCache = new Map();
  const outcomes = await Promise.all(dueSnapshot.docs.map((snapshot) =>
    deliverReminder({
      db,
      messaging,
      ref: snapshot.ref,
      now,
      tokenCache
    })
  ));
  for (const outcome of outcomes) summary[outcome] += 1;
  return summary;
}

module.exports = { sendDueReminders };
