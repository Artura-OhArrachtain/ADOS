"use strict";

const express = require("express");
const health = require("./api/health");
const registerToken = require("./api/register-fcm-token");
const unregisterToken = require("./api/unregister-fcm-token");
const syncReminders = require("./api/sync-reminders");
const sendDueReminders = require("./api/send-due-reminders");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "128kb" }));
app.get("/api/health", health);
app.options("/api/register-fcm-token", registerToken);
app.post("/api/register-fcm-token", registerToken);
app.options("/api/unregister-fcm-token", unregisterToken);
app.post("/api/unregister-fcm-token", unregisterToken);
app.options("/api/sync-reminders", syncReminders);
app.post("/api/sync-reminders", syncReminders);
app.get("/api/send-due-reminders", sendDueReminders);
app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    res.status(400).json({ error: "Request body must be valid JSON." });
    return;
  }
  console.error("Backend request failed.", error.code || "unknown");
  res.status(500).json({ error: "The request could not be completed." });
});

const port = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(port, "127.0.0.1", () => {
    console.log(`ADOS API listening on http://127.0.0.1:${port}`);
  });
}

module.exports = app;
