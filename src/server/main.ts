/** Entry point: start the API on loopback and, when a build exists, serve the web app too. */

import type { Server } from "node:http";
import path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { APP_NAME, type Config } from "../shared/types.ts";
import { aiProvider } from "./ai.ts";
import { createApp } from "./app.ts";
import { Board } from "./board.ts";
import { githubActions } from "./ci.ts";
import { Cache, homeDir, loadConfig } from "./config.ts";
import { openHistory } from "./history.ts";
import { adoptLoginShellPath } from "./loginPath.ts";
import { ReleaseRunner } from "./releaseRun.ts";
import { Remote } from "./remote.ts";
import { webApp } from "./webApp.ts";

/** Where `dist/` is relative to this file; set by the bundler, which puts it next to the bundle. */
declare const __REDPAW_DIST__: string | undefined;

const dist = fileURLToPath(
  new URL(typeof __REDPAW_DIST__ === "string" ? __REDPAW_DIST__ : "../../dist", import.meta.url),
);

// the single executable is what the tray app starts, outside any terminal (ADR 0015)
if (isSea()) adoptLoginShellPath();

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  // refuse to start rather than overwrite settings that could not be read
  console.error(`${error instanceof Error ? error.message : String(error)}\nFix or move the file, then start again.`);
  process.exit(1);
}

// an app started from Finder or the Start menu sees no environment variables, hence the config option
const port = Number(process.env.REDPAW_PORT ?? config.port ?? 4317);
const remotePort = Number(process.env.REDPAW_REMOTE_PORT ?? port + 1);

const cache = new Cache();
const ci = githubActions(cache);
const board = new Board(config, cache, ci);
const remote = new Remote(remotePort);
const history = openHistory();
// a run saved by an earlier start carries on (ADR 0021)
const runner = new ReleaseRunner({ board, ci, history, file: path.join(homeDir(), "release-run.json") });
runner
  .load()
  .catch((error) =>
    console.error(`Could not resume the release run: ${error instanceof Error ? error.message : String(error)}`),
  );
const app = createApp(board, cache, ci, remote, aiProvider, history, runner, path.join(homeDir(), "bump-run.json"));

const web = webApp(dist);
if (web) app.use("*", web);

// Loopback only, and the only listener whose requests count as local: this process can read every
// configured repo, so nothing off this machine gets in here.
serve({ fetch: (request, env) => app.fetch(request, { ...env, local: true }), hostname: "127.0.0.1", port }, () => {
  console.log(`${APP_NAME} listening on http://127.0.0.1:${port} (settings in ${homeDir()})`);
  if (!web) console.log("No build found: run `npm run build`, or use `npm run dev`.");
});

// The door for remote devices (ADR 0012): a second port, closed until a way in is switched on.
// Everything that arrives here needs a device token, whatever its headers say. Tailscale Serve
// forwards to it on loopback; the local network switch opens it on every interface.
let door: Server | null = null;
let doorHost: string | null = null;

/** True for the address of a connection made from this machine. An unknown address is not. */
function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function syncDoor(): void {
  const host = remote.lan ? "0.0.0.0" : remote.tailscale ? "127.0.0.1" : null;
  if (host === doorHost) return;
  door?.close();
  door?.closeAllConnections();
  door = null;
  doorHost = host;
  remote.doorError = null;
  if (!host) return;
  door = serve({
    // Tailscale Serve forwards from loopback, encrypted up to this machine; anything else on this
    // port came over the network as plain HTTP and may only read
    fetch: (request, env) => app.fetch(request, { ...env, plain: !isLoopback(env.incoming.socket.remoteAddress) }),
    hostname: host,
    port: remotePort,
  }) as Server;
  door.on("error", (error) => {
    remote.doorError = error.message;
    console.error(`Could not open port ${remotePort} for remote devices: ${error.message}`);
  });
  door.on("listening", () => console.log(`Remote devices can connect on port ${remotePort} (${host})`));
}

remote.onChange(syncDoor);
syncDoor();
