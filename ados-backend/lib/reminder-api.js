"use strict";

const { createHash } = require("node:crypto");
const { FieldValue, Timestamp, getAdminServices } = require("./firebase-admin");
const { applyCors, authenticate } = require("./fcm-api");

const MAX_TASKS_PER_SYNC = 500;
const MAX_SCHEDULED_REMINDERS = 200;
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function validateReminderSync(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { deviceId, tasks } = body;
  if (
    typeof deviceId !== "string" ||
    !DEVICE_ID_PATTERN.test(deviceId) ||
    !Array.isArray(tasks) ||
    tasks.length > MAX_TASKS_PER_SYNC
  ) {
    return null;
  }

  const taskIds = new Set();
  const normalizedTasks = [];
  for (const task of tasks) {
    if (
      !task ||
      typeof task !== "object" ||
      Array.isArray(task) ||
      typeof task.id !== "string" ||
      !task.id.trim() ||
      task.id.length > 128 ||
      task.id.trim() !== task.id ||
      typeof task.title !== "string" ||
      !task.title.trim() ||
      task.title.length > 500 ||
      typeof task.completed !== "boolean" ||
      (task.dueAt !== null && typeof task.dueAt !== "string") ||
      (task.dueAt !== null && !ISO_DATE_PATTERN.test(task.dueAt))
    ) {
      return null;
    }

    if (taskIds.has(task.id)) return null;
    taskIds.add(task.id);

    const dueAt = task.dueAt === null ? null : new Date(task.dueAt);
    if (dueAt && (!Number.isFinite(dueAt.getTime()) || dueAt.toISOString() !== task.dueAt)) {
      return null;
    }
    normalizedTasks.push({
      id: task.id,
      title: task.title.trim(),
      completed: task.completed,
      dueAt
    });
  }

  return { deviceId, tasks: normalizedTasks };
}

function reminderDocumentId(uid, deviceId, taskId) {
  return createHash("sha256").update(`${uid}\0${deviceId}\0${taskId}`).digest("hex");
}

function timestampMilliseconds(value) {
  if (value instanceof Date) return value.getTime();
  return typeof value?.toMillis === "function" ? value.toMillis() : NaN;
}

async function syncReminders(req, res) {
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

  const snapshot = validateReminderSync(req.body);
  if (!snapshot) {
    res.status(400).json({ error: "A valid device ID and task snapshot are required." });
    return;
  }
  const uid = await authenticate(req, res);
  if (!uid) return;

  try {
    const { db } = getAdminServices();
    const collection = db.collection("scheduled_reminders");
    const existingSnapshot = await collection.where("uid", "==", uid).get();
    const deviceDocs = existingSnapshot.docs.filter((doc) => doc.data().deviceId === snapshot.deviceId);
    const existingByTaskId = new Map(deviceDocs.map((doc) => [doc.data().taskId, doc]));
    const now = Date.now();
    const desired = [];

    for (const task of snapshot.tasks) {
      if (task.completed || !task.dueAt) continue;

      const previous = existingByTaskId.get(task.id);
      const sameSchedule = previous &&
        timestampMilliseconds(previous.data().scheduledAt) === task.dueAt.getTime();
      if (task.dueAt.getTime() <= now && !sameSchedule) continue;
      desired.push({ task, previous, sameSchedule });
    }

    if (desired.length > MAX_SCHEDULED_REMINDERS) {
      res.status(400).json({
        error: `A device can have at most ${MAX_SCHEDULED_REMINDERS} scheduled reminders.`
      });
      return;
    }

    const desiredIds = new Set(desired.map(({ task }) => task.id));
    const writes = [];
    for (const doc of deviceDocs) {
      if (!desiredIds.has(doc.data().taskId)) writes.push({ type: "delete", ref: doc.ref });
    }

    for (const { task, previous, sameSchedule } of desired) {
      const previousData = previous?.data();
      const preserveAttempt = sameSchedule &&
        ["pending", "sending"].includes(previousData?.status);
      const ref = collection.doc(reminderDocumentId(uid, snapshot.deviceId, task.id));
      const scheduledAt = Timestamp.fromDate(task.dueAt);
      writes.push({
        type: "set",
        ref,
        data: {
          uid,
          deviceId: snapshot.deviceId,
          taskId: task.id,
          title: task.title,
          scheduledAt,
          runAt: preserveAttempt && previousData.runAt
            ? previousData.runAt
            : scheduledAt,
          status: preserveAttempt ? previousData.status : "pending",
          attempts: preserveAttempt ? previousData.attempts || 0 : 0,
          leaseUntil: preserveAttempt ? previousData.leaseUntil || null : null,
          createdAt: previousData?.createdAt || FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        }
      });
    }

    for (let offset = 0; offset < writes.length; offset += 400) {
      const batch = db.batch();
      for (const write of writes.slice(offset, offset + 400)) {
        if (write.type === "delete") batch.delete(write.ref);
        else batch.set(write.ref, write.data);
      }
      await batch.commit();
    }

    res.status(200).json({ success: true, scheduledCount: desired.length });
  } catch (error) {
    console.error("Could not synchronize scheduled reminders.", error.code || "unknown");
    res.status(500).json({ error: "Could not synchronize scheduled reminders." });
  }
}

module.exports = { reminderDocumentId, syncReminders, validateReminderSync };
