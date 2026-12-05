import { env, pipeline } from "@huggingface/transformers";

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL("./assistant-runtime/onnx/", self.location.href).href;
env.backends.onnx.wasm.numThreads = 1;

let answererPromise;
let transcriberPromise;

function progress(data) {
  if (data.status === "progress" && Number.isFinite(data.progress)) {
    self.postMessage({ type: "progress", message: `Downloading local AI: ${Math.round(data.progress)}%` });
  }
}

async function answerer() {
  if (!answererPromise) {
    answererPromise = pipeline("question-answering", "Xenova/distilbert-base-cased-distilled-squad", {
      dtype: "q8",
      progress_callback: progress
    }).catch((error) => {
      answererPromise = null;
      throw error;
    });
  }
  return answererPromise;
}

async function transcriber() {
  if (!transcriberPromise) {
    transcriberPromise = pipeline("automatic-speech-recognition", "onnx-community/whisper-tiny.en", {
      dtype: "q8",
      progress_callback: progress
    }).catch((error) => {
      transcriberPromise = null;
      throw error;
    });
  }
  return transcriberPromise;
}

self.addEventListener("message", async (event) => {
  const { id, action } = event.data;
  try {
    if (action === "transcribe") {
      const model = await transcriber();
      const result = await model(event.data.audio);
      if (typeof result.text !== "string" || !result.text.trim()) throw new Error("No speech was recognized.");
      self.postMessage({ id, text: result.text.trim() });
    } else if (action === "answer") {
      const model = await answerer();
      let best;
      for (let index = 0; index < event.data.excerpts.length; index += 1) {
        const result = await model(event.data.question, event.data.excerpts[index]);
        if (typeof result.answer === "string" && Number.isFinite(result.score) &&
            (!best || result.score > best.score)) best = { ...result, index };
      }
      if (!best || best.score < 0.1) throw new Error("The helper could not find a confident answer in the saved material.");
      self.postMessage({ id, answer: best.answer, index: best.index });
    } else {
      throw new Error("Unknown local AI operation.");
    }
  } catch (error) {
    self.postMessage({ id, error: error.message || "Local AI failed." });
  }
});
