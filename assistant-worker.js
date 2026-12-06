import { env, pipeline } from "@huggingface/transformers";

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL("./assistant-runtime/onnx/", self.location.href).href;
env.backends.onnx.wasm.numThreads = 1;

let answererPromise;
let transcriberPromise;

function progress(id, data) {
  if (data.status === "progress" && Number.isFinite(data.progress)) {
    self.postMessage({ id, type: "progress", message: `Downloading ${data.file || "local AI model"}: ${Math.round(data.progress)}%` });
  }
}

async function answerer(id) {
  if (!answererPromise) {
    answererPromise = pipeline("question-answering", "Xenova/distilbert-base-cased-distilled-squad", {
      dtype: "q8",
      progress_callback: (data) => progress(id, data)
    }).catch((error) => {
      answererPromise = null;
      throw error;
    });
  }
  return answererPromise;
}

async function transcriber(id) {
  if (!transcriberPromise) {
    transcriberPromise = pipeline("automatic-speech-recognition", "onnx-community/whisper-base", {
      dtype: "q8",
      progress_callback: (data) => progress(id, data)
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
      const model = await transcriber(id);
      self.postMessage({ id, type: "progress", message: "Transcribing locally. This may take a few minutes…" });
      const options = { task: "transcribe", chunk_length_s: 30, stride_length_s: 5 };
      if (event.data.language) options.language = event.data.language;
      const result = await model(event.data.audio, options);
      if (typeof result.text !== "string" || !result.text.trim()) throw new Error("No speech was recognized.");
      self.postMessage({ id, text: result.text.trim() });
    } else if (action === "answer") {
      const model = await answerer(id);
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
