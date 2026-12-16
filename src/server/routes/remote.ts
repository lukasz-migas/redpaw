/** Remote access (ADR 0012): the session and pairing of a device, and managing access from this machine. */

import type { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { RemoteStatus, Session } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { terminalChoices } from "../config.ts";
import { DEVICE_COOKIE, deviceName, lanUrls } from "../remote.ts";
import { tailscaleServe, tailscaleStatus, tailscaleUnserve } from "../tailscale.ts";
import { attempt, type RouteContext, readBody } from "./shared.ts";

/** Register the routes of remote access. The app boundary keeps devices away from /api/remote. */
export function remoteRoutes(app: Hono<AppEnv>, { remote, history, record }: RouteContext): void {
  /** Tells the web app whether to show the board or the pairing screen. */
  app.get("/api/session", (c) => {
    const local = c.env?.local === true;
    const paired = !local && remote.verify(getCookie(c, DEVICE_COOKIE)) !== null;
    const session: Session = {
      local,
      paired,
      readOnly: c.env?.plain === true,
      ...(local || paired ? { terminals: terminalChoices() } : {}),
    };
    return c.json(session);
  });

  /** Trade a one-time pairing code for a device token, kept in a cookie scripts cannot read. */
  app.post("/api/pair", async (c) => {
    const { code } = await readBody(c);
    const name = deviceName(c.req.header("user-agent") ?? "");
    const token = typeof code === "string" ? remote.pair(code, name) : null;
    // a wrong code is not recorded: anyone who reaches the port could flood out the real entries
    if (!token) {
      return c.json({ error: "This pairing code is not valid any more. Make a new one on your computer." }, 400);
    }
    // recorded as the new device, which has no paired cookie yet
    await history.record({ type: "remote.pair", summary: `Paired ${name}`, device: name }, async () => undefined);
    setCookie(c, DEVICE_COOKIE, token, {
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
      maxAge: 400 * 86_400, // the longest browsers keep a cookie
      secure: c.req.header("x-forwarded-proto") === "https", // set by Tailscale Serve; the LAN is plain HTTP
    });
    return c.json({ ok: true });
  });

  app.get("/api/remote", async (c) => {
    const status: RemoteStatus = {
      lan: remote.lan,
      lanUrls: lanUrls(remote.port),
      tailscale: await tailscaleStatus(remote.port),
      doorError: remote.doorError,
      devices: remote.devices,
    };
    return c.json(status);
  });

  app.post("/api/remote/lan", async (c) => {
    const lan = (await readBody(c)).on === true;
    const fields = { type: "remote.lan" as const, summary: `Turned local network access ${lan ? "on" : "off"}` };
    await record(c, fields, async () => remote.setAccess({ lan }));
    return c.json({ ok: true });
  });

  /** Turn Tailscale Serve on or off for the port remote devices use. */
  app.post("/api/remote/tailscale", async (c) => {
    const on = (await readBody(c)).on === true;
    const fields = { type: "remote.tailscale" as const, summary: `Turned Tailscale access ${on ? "on" : "off"}` };
    return attempt(c, 500, () =>
      record(c, fields, async () => {
        if (!on) {
          remote.setAccess({ tailscale: false }); // first, so the door closes whatever Tailscale answers
          // Serve is left alone only when port 443 is known to serve something else by now. When
          // Tailscale cannot say, it is taken down: better than staying reachable while shown as off.
          if (!(await tailscaleStatus(remote.port)).busy) await tailscaleUnserve();
          return;
        }
        const status = await tailscaleStatus(remote.port);
        if (status.busy) throw new Error("Tailscale Serve already uses port 443 on this machine for something else");
        remote.setAccess({ tailscale: true }); // opens the port Serve forwards to
        try {
          await tailscaleServe(remote.port);
        } catch (error) {
          remote.setAccess({ tailscale: false });
          throw error;
        }
      }),
    );
  });

  app.post("/api/remote/pairing", (c) => c.json(remote.startPairing()));

  app.post("/api/remote/revoke", async (c) => {
    const { id } = await readBody(c);
    const device = remote.devices.find((known) => known.id === id);
    if (device) {
      await record(c, { type: "remote.revoke", summary: `Revoked ${device.name}` }, async () =>
        remote.revoke(device.id),
      );
    }
    return c.json({ ok: true });
  });
}
