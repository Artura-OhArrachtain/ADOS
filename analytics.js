"use strict";

const ANALYTICS_PREFIX = "ados.analytics.v1.";

function analyticsKey(accountId) {
  return `${ANALYTICS_PREFIX}${accountId || "guest"}`;
}

function readAnalytics(accountId) {
  const raw = localStorage.getItem(analyticsKey(accountId));
  if (!raw) return { days: {} };
  const data = JSON.parse(raw);
  if (!data || typeof data.days !== "object" || !data.days || Array.isArray(data.days)) {
    throw new Error("Local analytics data is invalid.");
  }
  return data;
}

function recordAnalytics(accountId, events) {
  if (!events.length) return;
  const data = readAnalytics(accountId);
  for (const { day, type, id } of events) {
    const entry = data.days[day] ||= { completed: [], rolled: [] };
    if (!Array.isArray(entry.completed) || !Array.isArray(entry.rolled)) throw new Error("Local analytics data is invalid.");
    if (!entry[type].includes(id)) entry[type].push(id);
  }
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 89);
  const oldest = toDateKey(cutoff);
  for (const day of Object.keys(data.days)) if (day < oldest) delete data.days[day];
  localStorage.setItem(analyticsKey(accountId), JSON.stringify(data));
}

function renderAnalytics() {
  const list = document.querySelector("#analytics-days");
  try {
    const { days } = readAnalytics(activeAccountId);
    const rows = [];
    let completed = 0;
    let rolled = 0;
    for (let offset = 6; offset >= 0; offset -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
      const day = toDateKey(date);
      const entry = days[day];
      if (entry && (!Array.isArray(entry.completed) || !Array.isArray(entry.rolled))) {
        throw new Error("Local analytics data is invalid.");
      }
      completed += entry?.completed.length || 0;
      rolled += entry?.rolled.length || 0;
      rows.push(`<tr><th scope="row">${escapeHtml(formatDate(day, { weekday: "short", month: "short", day: "numeric" }))}</th><td>${entry?.completed.length || 0}</td><td>${entry?.rolled.length || 0}</td></tr>`);
    }
    list.innerHTML = rows.join("");
    document.querySelector("#analytics-completed-total").textContent = String(completed);
    document.querySelector("#analytics-rolled-total").textContent = String(rolled);
    document.querySelector("#analytics-status").textContent = "";
  } catch (error) {
    console.error("Could not load local analytics.", error);
    list.innerHTML = "";
    document.querySelector("#analytics-completed-total").textContent = "—";
    document.querySelector("#analytics-rolled-total").textContent = "—";
    document.querySelector("#analytics-status").textContent = "Could not load local analytics. Your tasks are unaffected.";
  }
}
