import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";

// Catches accidental binaries (screenshots, builds, dumps) before they land in history.
const LIMIT = 1_000_000;

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const oversized = files
  .map((file) => ({ file, size: statSync(file, { throwIfNoEntry: false })?.size ?? 0 }))
  .filter(({ size }) => size > LIMIT);

if (oversized.length) {
  for (const { file, size } of oversized) console.error(`${file}: ${size.toLocaleString("en-US")} bytes`);
  console.error(`Tracked files must be ${LIMIT.toLocaleString("en-US")} bytes or smaller.`);
  process.exit(1);
}
console.log(`${files.length} tracked files are within ${LIMIT.toLocaleString("en-US")} bytes.`);
