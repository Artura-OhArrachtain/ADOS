"use strict";

module.exports = function health(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "Use GET for this endpoint." });
    return;
  }
  res.status(200).json({ status: "ok" });
};
