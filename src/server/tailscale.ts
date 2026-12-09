/**
 * The Tailscale CLI, for HTTPS access from anywhere in the user's tailnet (ADR 0012). Only fixed
 * commands are run. redpaw does not install Tailscale or sign in; it reads the state and turns
 * Tailscale Serve on or off for one port.
 */

import { execFile } from "node:child_process";
import type { TailscaleStatus } from "../shared/types.ts";
import { commandText, noteCommand } from "./history.ts";

/** Where the CLI is found: on the PATH, or inside the macOS app. */
const BINARIES = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

/** The HTTPS port Serve listens on in the tailnet. */
const SERVE_PORT = 443;

function exec(binary: string, args: string[], timeout: number): Promise<string> {
  const done = noteCommand(() => commandText(binary, args));
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout }, (error, stdout, stderr) => {
      done(!error);
      if (!error) resolve(stdout);
      else reject(Object.assign(new Error((stderr || stdout || error.message).trim()), { code: error.code }));
    });
  });
}

/** Run the CLI and return what it printed. Rejects with code ENOENT when it is not installed. */
async function tailscale(binaries: string[], args: string[], timeout = 10_000): Promise<string> {
  for (const binary of binaries) {
    try {
      return await exec(binary, args, timeout);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw Object.assign(new Error("Tailscale is not installed on this machine"), { code: "ENOENT" });
}

function target(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Whether Tailscale is installed and connected, and whether Serve already forwards to `port`. */
export async function tailscaleStatus(port: number, binaries: string[] = BINARIES): Promise<TailscaleStatus> {
  const off: TailscaleStatus = { installed: true, running: false, serving: false, busy: false, url: null };
  let status: { BackendState?: string; Self?: { DNSName?: string } };
  try {
    status = JSON.parse(await tailscale(binaries, ["status", "--json"]));
  } catch (error) {
    return { ...off, installed: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  const name = (status.Self?.DNSName ?? "").replace(/\.$/, ""); // the name ends with a dot
  if (status.BackendState !== "Running" || !name) return off;

  type ServeConfig = {
    TCP?: Record<string, unknown>;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  };
  let serve: ServeConfig = {};
  try {
    serve = JSON.parse(await tailscale(binaries, ["serve", "status", "--json"])) ?? {};
  } catch {
    // an old CLI without Serve, or nothing to report: treated as not serving
  }
  const serving = serve.Web?.[`${name}:${SERVE_PORT}`]?.Handlers?.["/"]?.Proxy === target(port);
  const busy = !serving && serve.TCP?.[String(SERVE_PORT)] !== undefined;
  return { installed: true, running: true, serving, busy, url: `https://${name}` };
}

/**
 * Make Tailscale Serve forward this machine's HTTPS address to `port` on loopback. Rejects with
 * what the CLI said, which is how it explains that Serve or HTTPS must first be enabled.
 */
export async function tailscaleServe(port: number, binaries: string[] = BINARIES): Promise<void> {
  // the CLI waits when Serve has to be enabled in the admin console first; the timeout ends that
  await tailscale(binaries, ["serve", "--bg", `--https=${SERVE_PORT}`, target(port)], 20_000);
}

/** Stop forwarding. */
export async function tailscaleUnserve(binaries: string[] = BINARIES): Promise<void> {
  await tailscale(binaries, ["serve", `--https=${SERVE_PORT}`, "off"]);
}
