"use strict";

const { timingSafeEqual } = require("node:crypto");
const { getAdminServices } = require("../lib/firebase-admin");
const { sendDueReminders } = require("../lib/reminder-scheduler");

function isAuthorized(req, expectedSecret) {
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || "");
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(expectedSecret);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

module.exports = async function sendDueRemindersHandler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "Use GET for this endpoint." });
    return;
  }

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || cronSecret.length < 32) {
    res.status(503).json({ error: "Scheduled reminder delivery is not configured." });
    return;
  }
  if (!isAuthorized(req, cronSecret)) {
    res.status(401).json({ error: "Cron authorization is invalid." });
    return;
  }

  try {
    const { db, messaging } = getAdminServices();
    const summary = await sendDueReminders({ db, messaging });
    res.status(200).json({ success: true, ...summary });
  } catch (error) {
    console.error("Could not send due reminders.", error.code || "unknown");
    res.status(500).json({ error: "Could not send due reminders." });
  }
};
