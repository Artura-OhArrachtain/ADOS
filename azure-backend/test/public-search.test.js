"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { publicSearch } = require("../src/public-search");

test("sends only the public question and returns provider source links", async () => {
  const result = await publicSearch({ query: "  Public question?  " }, "test-key", async (url, options) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(options.body);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].content, "Search the public web and answer this question: Public question?");
    return { ok: true, json: async () => ({ choices: [{ message: {
      content: "An answer",
      executed_tools: [{ search_results: { results: [
        { title: "Source", url: "https://example.org/article" },
        { title: "Duplicate", url: "https://example.org/article" },
        { title: "Unsafe", url: "javascript:alert(1)" }
      ] } }]
    } }] }) };
  });
  assert.deepEqual(result, { answer: "An answer", sources: [{ title: "Source", url: "https://example.org/article" }] });
});

test("rejects extra private context and empty or oversized queries", async () => {
  for (const body of [{ query: "question", notes: "private" }, { query: "  " }, { query: "x".repeat(1001) }]) {
    await assert.rejects(publicSearch(body, "test-key"), { status: 400 });
  }
});

test("fails rather than presenting model-generated links as sources", async () => {
  const fakeFetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: {
    content: "A link: https://example.org/",
    executed_tools: []
  } }] }) });
  await assert.rejects(publicSearch({ query: "question" }, "test-key", fakeFetch), /did not return source links/);
});
