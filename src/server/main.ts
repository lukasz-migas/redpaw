/** Entry point: start the API on loopback and, when a build exists, serve the web app too. */

import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { APP_NAME, type Config } from "../shared/types.ts";
import { createApp } from "./app.ts";
import { Board } from "./board.ts";
import { githubActions } from "./ci.ts";
import { Cache, homeDir, loadConfig } from "./config.ts";
import { Remote } from "./remote.ts";

const port = Number(process.env.REDPAW_PORT ?? 4317);
const remotePort = Number(process.env.REDPAW_REMOTE_PORT ?? port + 1);
const dist = fileURLToPath(new URL("../../dist", import.meta.url));

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  // refuse to start rather than overwrite settings that could not be read
  console.error(`${error instanceof Error ? error.message : String(error)}\nFix or move the file, then start again.`);
  process.exit(1);
}

const cache = new Cache();
const ci = githubActions(cache);
const board = new Board(config, cache, ci);
const remote = new Remote(remotePort);
const app = createApp(board, cache, ci, remote);

if (existsSync(dist)) app.use("*", serveStatic({ root: dist }));

// Loopback only, and the only listener whose requests count as local: this process can read every
// configured repo, so nothing off this machine gets in here.
serve({ fetch: (request, env) => app.fetch(request, { ...env, local: true }), hostname: "127.0.0.1", port }, () => {
  console.log(`${APP_NAME} listening on http://127.0.0.1:${port} (settings in ${homeDir()})`);
  if (!existsSync(dist)) console.log("No build found: run `npm run build`, or use `npm run dev`.");
});

// The door for remote devices (ADR 0012): a second port, closed until a way in is switched on.
// Everything that arrives here needs a device token, whatever its headers say. Tailscale Serve
// forwards to it on loopback; the local network switch opens it on every interface.
let door: Server | null = null;
let doorHost: string | null = null;

function syncDoor(): void {
  const host = remote.lan ? "0.0.0.0" : remote.tailscale ? "127.0.0.1" : null;
  if (host === doorHost) return;
  door?.close();
  door?.closeAllConnections();
  door = null;
  doorHost = host;
  remote.doorError = null;
  if (!host) return;
  door = serve({ fetch: app.fetch, hostname: host, port: remotePort }) as Server;
  door.on("error", (error) => {
    remote.doorError = error.message;
    console.error(`Could not open port ${remotePort} for remote devices: ${error.message}`);
  });
  door.on("listening", () => console.log(`Remote devices can connect on port ${remotePort} (${host})`));
}

remote.onChange(syncDoor);
syncDoor();
