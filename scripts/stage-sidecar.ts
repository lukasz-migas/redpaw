/**
 * Copy the single executable into src-tauri/binaries/ under the name Tauri expects for a sidecar,
 * `redpaw-server-<target triple>` (ADR 0015). Tauri runs this before `tauri build`.
 *
 *   node scripts/stage-sidecar.ts
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const ext = process.platform === "win32" ? ".exe" : "";
const source = path.join(root, "build", "sea", `redpaw-server${ext}`);

if (!existsSync(source)) {
  console.error("No single executable in build/sea/: run `npm run build:sea` first.");
  process.exit(1);
}

// set by `tauri build`; rustc's host triple when run by hand
const triple =
  process.env.TAURI_ENV_TARGET_TRIPLE ??
  /^host: (\S+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
if (!triple) {
  console.error("Could not tell the target triple: set TAURI_ENV_TARGET_TRIPLE or install Rust.");
  process.exit(1);
}

const dir = path.join(root, "src-tauri", "binaries");
mkdirSync(dir, { recursive: true });
const target = path.join(dir, `redpaw-server-${triple}${ext}`);
copyFileSync(source, target);
console.log(`Staged ${path.relative(root, target)}`);
