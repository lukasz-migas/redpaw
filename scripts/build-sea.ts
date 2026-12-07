/**
 * Build the single executable build/sea/redpaw-server (redpaw-server.exe on Windows) from the
 * bundle in build/npm/, with every file of the web app embedded (ADR 0015). Run
 * `npm run build:server` first.
 *
 *   node scripts/build-sea.ts
 *
 * Needs Node 25.5 or newer to run (`--build-sea`). The binary it builds on must be an official
 * Node build: Homebrew's links Node as a shared library and cannot become a single executable. Set
 * REDPAW_NODE to the `node` from a nodejs.org download when `node` on the PATH is not one.
 *
 * On macOS the result is signed ad hoc so it runs locally; release builds sign it again with the
 * Developer ID.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = path.join(root, "build", "npm");
const out = path.join(root, "build", "sea");
const name = process.platform === "win32" ? "redpaw-server.exe" : "redpaw-server";
const base = process.env.REDPAW_NODE ?? process.execPath;

if (!existsSync(path.join(bundle, "redpaw.mjs"))) {
  console.error("No bundle in build/npm/: run `npm run build:server` first.");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// served by src/server/webApp.ts under the same keys
const web = path.join(bundle, "dist");
const assets: Record<string, string> = {};
for (const entry of readdirSync(web, { recursive: true, encoding: "utf8" })) {
  const file = path.join(web, entry);
  if (statSync(file).isFile()) assets[`dist/${entry.split(path.sep).join("/")}`] = file;
}

const config = path.join(out, "sea-config.json");
const seaConfig = {
  main: path.join(bundle, "redpaw.mjs"),
  mainFormat: "module",
  executable: base,
  output: path.join(out, name),
  disableExperimentalSEAWarning: true,
  assets,
};
writeFileSync(config, `${JSON.stringify(seaConfig, null, 2)}\n`);

try {
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });
} catch {
  console.error(
    `Could not build from ${base}. If it is Homebrew's Node, set REDPAW_NODE to an official build from nodejs.org.`,
  );
  process.exit(1);
}

if (process.platform === "darwin") {
  execFileSync("codesign", ["--sign", "-", "--force", path.join(out, name)], { stdio: "inherit" });
}

console.log(`Built ${path.relative(root, path.join(out, name))} with ${Object.keys(assets).length} web files`);
