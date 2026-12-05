"use strict";

const { SyncError } = require("./task-state");

async function publicSearch(body, apiKey, fetchImpl = fetch) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "query") ||
      typeof body.query !== "string" || !body.query.trim() || body.query.length > 1000) {
    throw new SyncError(400, "Enter a public search question of at most 1,000 characters.");
  }
  if (!apiKey) throw new Error("Public search is not configured.");
  const response = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: "openai/gpt-oss-20b",
      messages: [{ role: "user", content: `Search the public web and answer this question: ${body.query.trim()}` }],
      tools: [{ type: "browser_search" }],
      tool_choice: "required",
      reasoning_effort: "low",
      max_completion_tokens: 1500
    }),
    signal: AbortSignal.timeout(90_000)
  });
  if (!response.ok) throw new Error(`Public search provider returned HTTP ${response.status}.`);
  const data = await response.json();
  const message = data.choices?.[0]?.message;
  if (typeof message?.content !== "string" || !message.content.trim() ||
      !Array.isArray(message.executed_tools)) throw new Error("Public search returned an invalid response.");
  const sources = [];
  const seen = new Set();
  for (const tool of message.executed_tools) {
    for (const result of tool.search_results?.results || []) {
      if (typeof result.url !== "string" || typeof result.title !== "string") continue;
      let url;
      try {
        url = new URL(result.url);
      } catch {
        continue;
      }
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
      seen.add(url.href);
      sources.push({ title: result.title.slice(0, 300), url: url.href });
      if (sources.length === 10) break;
    }
    if (sources.length === 10) break;
  }
  if (!sources.length) throw new Error("Public search did not return source links.");
  return { answer: message.content.slice(0, 20_000), sources };
}

module.exports = { publicSearch };
