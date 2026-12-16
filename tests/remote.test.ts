import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, terminalChoices } from "../src/server/config.ts";
import { DEVICE_COOKIE, deviceName, Remote } from "../src/server/remote.ts";
import { tailscaleServe, tailscaleStatus, tailscaleUnserve } from "../src/server/tailscale.ts";
import type { Pairing, RemoteStatus } from "../src/shared/types.ts";
import { PairPage } from "../src/web/components/PairPage.tsx";
import { reachable } from "../src/web/components/RemoteDialog.tsx";
import { pairCode } from "../src/web/route.ts";

const MINUTE = 60_000;

describe("Remote", () => {
  it("pairs a device once per code and knows it by its token", () => {
    const remote = new Remote(4318, null);
    const { code } = remote.startPairing();
    expect(remote.pair("wrong", "Phone")).toBeNull();
    const token = remote.pair(code, "Phone");
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(remote.pair(code, "Second phone")).toBeNull(); // the code is used up
    expect(remote.devices).toMatchObject([{ name: "Phone", lastSeenAt: null }]);
    expect(remote.verify(token ?? undefined)).toMatchObject({ name: "Phone" });
    expect(remote.verify("not-a-token")).toBeNull();
    expect(remote.verify(undefined)).toBeNull();
  });

  it("lets a code run out, and a new code replace an old one", () => {
    const remote = new Remote(4318, null);
    const first = remote.startPairing(0);
    expect(remote.pair(first.code, "Late", 11 * MINUTE)).toBeNull();
    const old = remote.startPairing(0);
    const fresh = remote.startPairing(0);
    expect(remote.pair(old.code, "Old", MINUTE)).toBeNull();
    expect(remote.pair(fresh.code, "Fresh", MINUTE)).not.toBeNull();
  });

  it("keeps devices in its file without their tokens, and forgets a revoked one", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "redpaw-remote-")), "remote.json");
    const remote = new Remote(4318, file);
    remote.setAccess({ lan: true });
    const token = remote.pair(remote.startPairing().code, "Phone") as string;
    expect(readFileSync(file, "utf8")).not.toContain(token);

    const reloaded = new Remote(4318, file);
    expect(reloaded.lan).toBe(true);
    expect(reloaded.tailscale).toBe(false);
    const device = reloaded.verify(token);
    expect(device?.lastSeenAt).not.toBeNull();

    let changes = 0;
    reloaded.onChange(() => changes++);
    reloaded.revoke(device?.id ?? "");
    expect(changes).toBe(1);
    expect(reloaded.verify(token)).toBeNull();
    expect(new Remote(4318, file).devices).toEqual([]);
  });

  it("names a device after its browser", () => {
    expect(
      deviceName(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("iPhone, Safari");
    expect(
      deviceName("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36"),
    ).toBe("Android, Chrome");
    expect(
      deviceName(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("Windows, Edge");
    expect(deviceName("curl/8.7.1")).toBe("Unknown device");
  });
});

describe("the port for remote devices", () => {
  const board = {
    snapshot: { viewer: "me" },
    config: {},
    subscribe: () => () => undefined,
  } as unknown as Board;
  const remote = new Remote(4318, null);
  const app = createApp(board, new Cache(":memory:"), {} as CiProvider, remote);
  const LOCAL = { local: true };
  const HOST = "192.168.1.20:4318";

  /** A request as a phone sends it: through the remote port, so without the local flag. */
  const phone = (url: string, headers: Record<string, string> = {}, body?: unknown) =>
    app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { host: HOST, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const onComputer = (url: string, body?: unknown) =>
    app.request(
      url,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      LOCAL,
    );
  const newCode = async () => ((await (await onComputer("/api/remote/pairing", {})).json()) as Pairing).code;
  /** Pair a new device and return its cookie header. */
  const pair = async (headers: Record<string, string> = {}) => {
    const response = await phone("/api/pair", headers, { code: await newCode() });
    const set = response.headers.get("set-cookie") ?? "";
    return { set, cookie: set.split(";")[0] as string };
  };

  it("lets an unpaired device see only whether it is paired", async () => {
    expect((await phone("/api/snapshot")).status).toBe(401);
    expect((await phone("/api/events")).status).toBe(401);
    expect(await (await phone("/api/session")).json()).toEqual({ local: false, paired: false, readOnly: false });
    expect((await phone("/api/remote/pairing", {}, {})).status).toBe(401);
    // a loopback Host header earns nothing: trust comes from the port, not from what a request says
    expect((await app.request("/api/snapshot", { headers: { host: "127.0.0.1:4317" } })).status).toBe(401);
    expect(await (await onComputer("/api/session")).json()).toEqual({
      local: true,
      paired: false,
      readOnly: false,
      terminals: terminalChoices(),
    });
  });

  it("answers the tray app's health check locally only", async () => {
    expect(await (await onComputer("/api/health")).json()).toEqual({ app: "redpaw", remote: false });
    expect((await phone("/api/health")).status).toBe(401);
  });

  it("pairs with a one-time code and then serves the device", async () => {
    expect((await phone("/api/pair", {}, { code: "guess" })).status).toBe(400);
    const code = await newCode();
    const response = await phone("/api/pair", { "user-agent": "Mozilla/5.0 (iPhone) Safari/604.1" }, { code });
    expect(response.status).toBe(200);
    const set = response.headers.get("set-cookie") ?? "";
    expect(set).toMatch(new RegExp(`^${DEVICE_COOKIE}=[\\w-]{43}; `));
    expect(set).toContain("HttpOnly");
    expect(set).toContain("SameSite=Strict");
    expect(set).not.toContain("Secure"); // plain HTTP on the local network
    expect((await phone("/api/pair", {}, { code })).status).toBe(400);

    const cookie = set.split(";")[0] as string;
    expect((await phone("/api/snapshot", { cookie })).status).toBe(200);
    expect(await (await phone("/api/session", { cookie })).json()).toEqual({
      local: false,
      paired: true,
      readOnly: false,
      terminals: terminalChoices(),
    });
    expect(remote.devices).toMatchObject([{ name: "iPhone, Safari" }]);
  });

  it("marks the cookie secure behind Tailscale Serve", async () => {
    const { set } = await pair({ host: "mac.tail1234.ts.net", "x-forwarded-proto": "https" });
    expect(set).toContain("Secure");
  });

  it("refuses calls from other sites and keeps remote access settings on the computer", async () => {
    const { cookie } = await pair();
    expect((await phone("/api/snapshot", { cookie, origin: `http://${HOST}` })).status).toBe(200);
    expect((await phone("/api/snapshot", { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await phone("/api/pair", { origin: "https://evil.example" }, { code: await newCode() })).status).toBe(403);
    for (const url of ["/api/remote/pairing", "/api/remote/lan", "/api/remote/tailscale", "/api/remote/revoke"]) {
      expect([url, (await phone(url, { cookie }, { on: true })).status]).toEqual([url, 403]);
    }
    expect((await phone("/api/remote", { cookie })).status).toBe(403);
    expect(remote.lan).toBe(false);
  });

  it("lets a device on an unencrypted connection read but not change anything", async () => {
    const PLAIN = { plain: true };
    const plain = (url: string, cookie: string, body?: unknown) =>
      app.request(
        url,
        {
          method: body === undefined ? "GET" : "POST",
          headers: { host: HOST, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        PLAIN,
      );
    // pairing itself still works over the plain connection
    const paired = await plain("/api/pair", "", { code: await newCode() });
    expect(paired.status).toBe(200);
    const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0] as string;

    expect((await plain("/api/snapshot", cookie)).status).toBe(200);
    expect(await (await plain("/api/session", cookie)).json()).toEqual({
      local: false,
      paired: true,
      readOnly: true,
      terminals: terminalChoices(),
    });
    const refused = await plain("/api/git/push", cookie, { path: "/anywhere" });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toContain("not encrypted");
    // the same device through Tailscale Serve, which arrives from loopback, may change things
    expect((await phone("/api/git/push", { cookie }, { path: "/anywhere" })).status).not.toBe(403);
  });

  it("shows the computer the devices without their secrets, and switches the local network", async () => {
    const status = (await (await onComputer("/api/remote")).json()) as RemoteStatus;
    expect(status.lan).toBe(false);
    expect(status.devices.length).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain("hash");
    expect((await onComputer("/api/remote/lan", { on: true })).status).toBe(200);
    expect(remote.lan).toBe(true);
  });

  it("stops serving a device the moment it is revoked, an open stream included", async () => {
    const { cookie } = await pair();
    const device = remote.devices.at(-1);
    const stream = await phone("/api/events", { cookie });
    expect(stream.status).toBe(200);
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    // the settings follow the snapshot; after them the stream is quiet
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: config")) text += decoder.decode((await reader.read()).value);
    expect(text).toContain("event: snapshot");

    expect((await onComputer("/api/remote/revoke", { id: device?.id })).status).toBe(200);
    expect((await reader.read()).done).toBe(true);
    expect((await phone("/api/snapshot", { cookie })).status).toBe(401);
  });
});

describe("Tailscale CLI", () => {
  const NAME = "mac.tail1234.ts.net";
  const SERVING = `{"TCP":{"443":{"HTTPS":true}},"Web":{"${NAME}:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4318"}}}}}`;

  /** A stand-in for the tailscale CLI that keeps its Serve configuration in a file. */
  function fakeTailscale(status: string, serve = "{}", serveFails = ""): string[] {
    const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-tailscale-"));
    writeFileSync(path.join(dir, "serve.json"), serve);
    const script = `#!/bin/sh
case "$*" in
  "status --json") echo '${status}' ;;
  "serve status --json") cat "${dir}/serve.json" ;;
  "serve --bg --https=443 http://127.0.0.1:4318")
    ${serveFails ? `echo "${serveFails}" >&2; exit 1` : `echo '${SERVING}' > "${dir}/serve.json"`} ;;
  "serve --https=443 off") echo '{}' > "${dir}/serve.json" ;;
  *) echo "unexpected arguments: $*" >&2; exit 2 ;;
esac
`;
    writeFileSync(path.join(dir, "tailscale"), script);
    chmodSync(path.join(dir, "tailscale"), 0o755);
    return [path.join(dir, "tailscale")];
  }
  const RUNNING = `{"BackendState":"Running","Self":{"DNSName":"${NAME}."}}`;

  it("reports a machine without Tailscale, and one that is not signed in", async () => {
    expect(await tailscaleStatus(4318, ["/nonexistent/tailscale"])).toEqual({
      installed: false,
      running: false,
      serving: false,
      busy: false,
      url: null,
    });
    expect(await tailscaleStatus(4318, fakeTailscale('{"BackendState":"NeedsLogin","Self":{"DNSName":""}}'))).toEqual({
      installed: true,
      running: false,
      serving: false,
      busy: false,
      url: null,
    });
  });

  it("turns Serve on for the port and off again", async () => {
    const cli = fakeTailscale(RUNNING);
    expect(await tailscaleStatus(4318, cli)).toEqual({
      installed: true,
      running: true,
      serving: false,
      busy: false,
      url: `https://${NAME}`,
    });
    await tailscaleServe(4318, cli);
    expect(await tailscaleStatus(4318, cli)).toMatchObject({ serving: true, busy: false });
    expect(await tailscaleStatus(5000, cli)).toMatchObject({ serving: false, busy: true }); // 443 goes elsewhere
    await tailscaleUnserve(cli);
    expect(await tailscaleStatus(4318, cli)).toMatchObject({ serving: false, busy: false });
  });

  it("passes on what the CLI says when Serve cannot be set up", async () => {
    const cli = fakeTailscale(RUNNING, "{}", "Serve is not enabled on your tailnet.");
    await expect(tailscaleServe(4318, cli)).rejects.toThrow("Serve is not enabled on your tailnet.");
    await expect(tailscaleServe(4318, ["/nonexistent/tailscale"])).rejects.toThrow("Tailscale is not installed");
  });
});

describe("pairing in the web app", () => {
  it("reads the code from a pairing link only", () => {
    expect(pairCode("#/pair/AbC-123_x")).toBe("AbC-123_x");
    expect(pairCode("#/pair/")).toBeNull();
    expect(pairCode("#/pair/a/b")).toBeNull();
    expect(pairCode("#/pull/org/app/1")).toBeNull();
  });

  it("offers the Tailscale address first and only the ways in that are on", () => {
    const status: RemoteStatus = {
      lan: false,
      lanUrls: ["http://192.168.1.20:4318"],
      tailscale: { installed: true, running: true, serving: false, busy: false, url: "https://mac.tail1234.ts.net" },
      doorError: null,
      devices: [],
    };
    expect(reachable(status)).toEqual([]);
    expect(reachable({ ...status, lan: true })).toEqual(["http://192.168.1.20:4318"]);
    expect(reachable({ ...status, lan: true, tailscale: { ...status.tailscale, serving: true } })).toEqual([
      "https://mac.tail1234.ts.net",
      "http://192.168.1.20:4318",
    ]);
  });

  it("tells an unpaired device what to do", () => {
    const render = (code: string | null) =>
      renderToString(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PairPage, { code })),
      );
    expect(render(null)).toContain("This device is not paired");
    expect(render("abc")).toContain("Pairing this device");
  });
});
