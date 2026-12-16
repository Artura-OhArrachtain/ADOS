import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outputDirectory = resolve(projectRoot, "www");
const webAssets = [
  "index.html",
  "styles.css",
  "app.js",
  "task-merge.js",
  "calendar-ics.js",
  "analytics.js",
  "google-calendar-config.js",
  "GOOGLE_CALENDAR_SETUP.md",
  "manifest.webmanifest",
  "icon-180.png",
  "icon-192.png",
  "icon-512.png",
  "icon-180.svg",
  "icon-192.svg",
  "icon-512.svg",
  "nav-pal.png",
  "nav-pal-notes.png",
  "nav-home.svg",
  "nav-planner.svg",
  "nav-all-tasks.svg"
];

await mkdir(outputDirectory, { recursive: true });
await Promise.all(["firebase-config.js", "firebase-options.js", "nav-home.png", "nav-planner.png", "nav-all-tasks.png"].map((file) =>
  rm(resolve(outputDirectory, file), { force: true })
));
await Promise.all(webAssets.map((file) =>
  copyFile(resolve(projectRoot, file), resolve(outputDirectory, file))
));

for (const [source, destination, pattern] of [
  ["node_modules/onnxruntime-web/dist", "assistant-runtime/onnx", /^ort-wasm-simd-threaded.*\.(mjs|wasm)$/],
  ["node_modules/tesseract.js-core", "assistant-runtime/ocr", /^tesseract-core.*\.wasm\.js$/]
]) {
  const target = resolve(outputDirectory, destination);
  await mkdir(target, { recursive: true });
  const files = (await readdir(resolve(projectRoot, source))).filter((file) => pattern.test(file));
  await Promise.all(files.map((file) => copyFile(resolve(projectRoot, source, file), resolve(target, file))));
}
await Promise.all([
  copyFile(resolve(projectRoot, "node_modules/tesseract.js/dist/worker.min.js"), resolve(outputDirectory, "assistant-runtime/ocr/worker.min.js")),
  copyFile(resolve(projectRoot, "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"), resolve(outputDirectory, "assistant-runtime/ocr/eng.traineddata.gz")),
  copyFile(resolve(projectRoot, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs"), resolve(outputDirectory, "assistant-runtime/pdf.worker.min.mjs"))
]);

await build({
  entryPoints: [resolve(projectRoot, "src/backup.ts")],
  outfile: resolve(outputDirectory, "backup.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  globalName: "ADOSBackup",
  target: "es2022",
  minify: true
});

for (const entry of ["assistant", "assistant-worker"]) {
  await build({
    entryPoints: [resolve(projectRoot, `${entry}.js`)],
    outfile: resolve(outputDirectory, `${entry}.js`),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true
  });
}

await build({
  entryPoints: [resolve(projectRoot, "scripts/native-google-auth-entry.mjs")],
  outfile: resolve(outputDirectory, "native-google-auth.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  minify: true
});

await build({
  entryPoints: [resolve(projectRoot, "azure-reminders.js")],
  outfile: resolve(outputDirectory, "auth.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  minify: true
});

await build({
  entryPoints: [resolve(projectRoot, "azure-sync.js")],
  outfile: resolve(outputDirectory, "azure-sync.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  minify: true
});

await build({
  entryPoints: [resolve(projectRoot, "service-worker.js")],
  outfile: resolve(outputDirectory, "service-worker.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2020",
  minify: true
});

// A new cache name for every app shell change, so returning visitors never keep stale files.
const shellHash = createHash("sha256");
const shellFiles = (await readdir(outputDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name !== "service-worker.js")
  .map((entry) => entry.name)
  .sort();
for (const file of shellFiles) {
  shellHash.update(file).update("\0").update(await readFile(resolve(outputDirectory, file))).update("\0");
}
const workerPath = resolve(outputDirectory, "service-worker.js");
const worker = await readFile(workerPath, "utf8");
if (!worker.includes("__BUILD_HASH__")) throw new Error("service-worker.js is missing the __BUILD_HASH__ cache placeholder.");
await writeFile(workerPath, worker.replaceAll("__BUILD_HASH__", shellHash.digest("hex").slice(0, 16)));
