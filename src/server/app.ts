/**
 * HTTP API. Every write is a fixed operation on a worktree or a GitHub repo that is already on
 * the board; no route runs a command or touches a path or repo taken on trust from a request.
 *
 * This file is the app boundary: the checks every /api request passes, whatever route it is for.
 * The routes themselves are in routes/, one module per workflow (remote access, board, local git,
 * views across repos, release train, repo health, insights, CI and test view, AI summaries, issues, pull requests, action
 * history), with the board lookups and answer helpers they share in routes/shared.ts.
 */

import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { AiChoice, Device } from "../shared/types.ts";
import { APP_NAME } from "../shared/types.ts";
import { type AiProvider, aiProvider } from "./ai.ts";
import type { Board } from "./board.ts";
import type { CiProvider } from "./ci.ts";
import type { Cache } from "./config.ts";
import { ActionHistory } from "./history.ts";
import { ReleaseRunner } from "./releaseRun.ts";
import { DEVICE_COOKIE, type Remote } from "./remote.ts";
import { agentRoutes } from "./routes/agent.ts";
import { boardRoutes } from "./routes/board.ts";
import { ciRoutes } from "./routes/ci.ts";
import { gitRoutes } from "./routes/git.ts";
import { healthRoutes } from "./routes/health.ts";
import { historyRoutes } from "./routes/history.ts";
import { insightRoutes } from "./routes/insights.ts";
import { issueRoutes } from "./routes/issues.ts";
import { overviewRoutes } from "./routes/overview.ts";
import { pullRoutes } from "./routes/pulls.ts";
import { releaseRoutes } from "./routes/releases.ts";
import { remoteRoutes } from "./routes/remote.ts";
import { remotePruneRoutes } from "./routes/remotePrune.ts";
import { routeContext } from "./routes/shared.ts";
import { summaryRoutes } from "./routes/summaries.ts";
import { driftRoutes } from "./routes/versionDrift.ts";

/**
 * `local` is set by the listener on loopback and by nothing else, so a request is trusted because
 * of the port it came in on, never because of a header. `plain` is set by the listener for remote
 * devices when the connection came straight from the network, unencrypted, and not through
 * Tailscale Serve: such a request may read but not change anything, since its token can be overheard.
 */
export type AppEnv = { Bindings: { local?: boolean; plain?: boolean }; Variables: { device?: Device } };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True for a Host header that names this machine. */
function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOCAL_HOSTS.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** The host and port of an Origin header, or null when it is not an address. */
function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

/**
 * Build the API. Requests from this machine are served as they are; requests that come in on the
 * port for remote devices need the token of a paired device. Both kinds are checked so that other
 * web pages cannot call in. `ai` picks the summary provider for the current settings; tests pass
 * their own. `history` keeps the actions the routes take; without one, they are kept in memory.
 * `runner` is the release run (ADR 0021); without one, a run is kept in memory only.
 * `bumpFile` saves the Version drift bump run across restarts when set.
 */
export function createApp(
  board: Board,
  cache: Cache,
  ci: CiProvider,
  remote: Remote,
  ai: (choice: AiChoice) => AiProvider | null = aiProvider,
  history: ActionHistory = new ActionHistory(":memory:"),
  runner: ReleaseRunner = new ReleaseRunner({ board, ci, history, file: null }),
  bumpFile: string | null = null,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("/api/*", async (c, next) => {
    const host = c.req.header("host");
    const origin = c.req.header("origin");
    const local = c.env?.local === true;
    // On the local port the Host must be loopback, which blocks DNS rebinding.
    if (local && !isLocalHost(host)) return c.json({ error: "Only local requests are allowed" }, 403);
    // Only this app's own pages may call. A page served from anywhere else, another port of this
    // machine included, has another Origin, and a browser that says where a request comes from
    // (Sec-Fetch-Site) says "same-origin", or "none" for an address the user typed. The device
    // cookie is SameSite=Strict as well.
    const site = c.req.header("sec-fetch-site");
    if ((site && site !== "same-origin" && site !== "none") || (origin && hostOf(origin) !== host)) {
      return c.json({ error: "Cross-site requests are not allowed" }, 403);
    }
    // A change must be sent as JSON, which a browser lets no other page send without asking first.
    const changes = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (changes && !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? "")) {
      return c.json({ error: "The body must be sent as application/json" }, 415);
    }
    if (local) return next();
    // A remote device.
    if (c.req.path === "/api/session" || c.req.path === "/api/pair") return next();
    const device = remote.verify(getCookie(c, DEVICE_COOKIE));
    if (!device) return c.json({ error: "This device is not paired" }, 401);
    if (c.req.path === "/api/remote" || c.req.path.startsWith("/api/remote/")) {
      return c.json({ error: "Remote access is managed on the computer that runs the server" }, 403);
    }
    // saying that the page is hidden changes nothing but how often GitHub is polled
    if (changes && c.env?.plain === true && c.req.path !== "/api/events/visibility") {
      return c.json(
        { error: "This connection is not encrypted, so it can only read. Use Tailscale to make changes." },
        403,
      );
    }
    c.set("device", device);
    await next();
  });

  /**
   * For the tray app (ADR 0015): tells a redpaw server on the port apart from another program, and
   * whether remote access is on, for its status line.
   */
  app.get("/api/health", (c) => c.json({ app: APP_NAME, remote: remote.lan || remote.tailscale }));

  // Registered after the checks above, so every route passes them. No two routes share a method
  // and path, and none has a parameter or wildcard, so the order of the modules does not matter.
  const context = routeContext(board, cache, ci, remote, ai, history, runner);
  remoteRoutes(app, context);
  boardRoutes(app, context);
  gitRoutes(app, context);
  remotePruneRoutes(app, context);
  overviewRoutes(app, context);
  releaseRoutes(app, context);
  driftRoutes(app, context, bumpFile);
  healthRoutes(app, context);
  insightRoutes(app, context);
  ciRoutes(app, context);
  summaryRoutes(app, context);
  issueRoutes(app, context);
  pullRoutes(app, context);
  historyRoutes(app, context);
  agentRoutes(app, context);

  return app;
}
