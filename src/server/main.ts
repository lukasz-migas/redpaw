/** Entry point: start the API on loopback and, when a build exists, serve the web app too. */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { APP_NAME } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Board } from "./board.ts";
import { githubActions } from "./ci.ts";
import { Cache, homeDir, loadConfig } from "./config.ts";

const port = Number(process.env.REDPAW_PORT ?? 4317);
const dist = fileURLToPath(new URL("../../dist", import.meta.url));

const cache = new Cache();
const ci = githubActions(cache);
const board = new Board(loadConfig(), cache, ci);
const app = createApp(board, cache, ci);

if (existsSync(dist)) app.use("*", serveStatic({ root: dist }));

// Loopback only: this process can read every configured repo, so nothing off this machine may reach it.
serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, () => {
  console.log(`${APP_NAME} listening on http://127.0.0.1:${port} (settings in ${homeDir()})`);
  if (!existsSync(dist)) console.log("No build found: run `npm run build`, or use `npm run dev`.");
});
