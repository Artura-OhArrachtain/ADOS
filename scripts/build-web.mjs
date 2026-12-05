import { copyFile, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outputDirectory = resolve(projectRoot, "www");
const webAssets = [
  "index.html",
  "styles.css",
  "app.js",
  "native-google-auth.js",
  "google-calendar-config.js",
  "GOOGLE_CALENDAR_SETUP.md",
  "manifest.webmanifest",
  "icon-180.png",
  "icon-192.png",
  "icon-512.png",
  "icon-180.svg",
  "icon-192.svg",
  "icon-512.svg",
  "nav-home.png",
  "nav-planner.png",
  "nav-all-tasks.png",
  "nav-home.svg",
  "nav-planner.svg",
  "nav-all-tasks.svg"
];

await mkdir(outputDirectory, { recursive: true });
await Promise.all(["firebase-config.js", "firebase-options.js"].map((file) =>
  rm(resolve(outputDirectory, file), { force: true })
));
await Promise.all(webAssets.map((file) =>
  copyFile(resolve(projectRoot, file), resolve(outputDirectory, file))
));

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
