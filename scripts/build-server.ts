/**
 * Bundle the server into one file with the web app next to it, in build/npm/: the npm package, and
 * the input of the single executable (ADR 0015). Run `npm run build` first for dist/.
 *
 *   node scripts/build-server.ts
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = path.join(root, "build", "npm");
const dist = path.join(root, "dist");

if (!existsSync(path.join(dist, "index.html"))) {
  console.error("No web build in dist/: run `npm run build` first.");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "server", "main.ts")],
  outfile: path.join(out, "redpaw.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // main.ts finds dist/ relative to itself; in the package it sits next to the bundle
  define: { __REDPAW_DIST__: JSON.stringify("./dist") },
  banner: { js: "#!/usr/bin/env node" },
  // licence comments of the bundled dependencies, kept at the end of the file
  legalComments: "eof",
  logLevel: "warning",
});

cpSync(dist, path.join(out, "dist"), { recursive: true });
for (const file of ["README.md", "LICENSE"]) cpSync(path.join(root, file), path.join(out, file));

// Everything is bundled, so the published package has no dependencies of its own.
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const published = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  license: pkg.license,
  type: "module",
  bin: { [pkg.name]: "redpaw.mjs" },
  engines: pkg.engines,
};
writeFileSync(path.join(out, "package.json"), `${JSON.stringify(published, null, 2)}\n`);

console.log(`Bundled ${pkg.name} ${pkg.version} into ${path.relative(root, out)}/`);
