import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../assistant-worker.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");

test("local transcription loads the multilingual model and passes language and chunking options", async () => {
  let handler;
  const messages = [];
  let modelName;
  let transcriptionOptions;
  const context = vm.createContext({
    URL,
    env: { backends: { onnx: { wasm: {} } } },
    pipeline: async (_task, model, options) => {
      modelName = model;
      options.progress_callback({ status: "progress", file: "model.onnx", progress: 50 });
      return async (_audio, config) => {
        transcriptionOptions = config;
        return { text: "Bonjour" };
      };
    },
    self: {
      location: { href: "https://example.test/assistant-worker.js" },
      addEventListener(_type, callback) { handler = callback; },
      postMessage(message) { messages.push(message); }
    }
  });
  vm.runInContext(source, context);
  await handler({ data: { id: 7, action: "transcribe", audio: new Float32Array(16000), language: "fr" } });
  assert.equal(modelName, "onnx-community/whisper-base");
  assert.equal(transcriptionOptions.language, "fr");
  assert.equal(transcriptionOptions.task, "transcribe");
  assert.equal(transcriptionOptions.chunk_length_s, 30);
  assert.equal(transcriptionOptions.stride_length_s, 5);
  assert.equal(messages[0].id, 7);
  assert.equal(messages[0].type, "progress");
  assert.equal(messages.at(-1).text, "Bonjour");
});

test("a failed model download can be retried", async () => {
  let handler;
  let attempts = 0;
  const messages = [];
  const context = vm.createContext({
    URL,
    env: { backends: { onnx: { wasm: {} } } },
    pipeline: async () => {
      if (++attempts === 1) throw new Error("Download failed");
      return async () => ({ text: "Ready" });
    },
    self: {
      location: { href: "https://example.test/assistant-worker.js" },
      addEventListener(_type, callback) { handler = callback; },
      postMessage(message) { messages.push(message); }
    }
  });
  vm.runInContext(source, context);
  await handler({ data: { id: 1, action: "transcribe", audio: new Float32Array(1), language: "en" } });
  await handler({ data: { id: 2, action: "transcribe", audio: new Float32Array(1), language: "en" } });
  assert.equal(messages.find((message) => message.id === 1).error, "Download failed");
  assert.equal(messages.at(-1).text, "Ready");
  assert.equal(attempts, 2);
});
