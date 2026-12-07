import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { normaliseConfig } from "../src/server/config.ts";
import { extractPath, loginShellPath, mergePaths } from "../src/server/loginPath.ts";
import { assetHandler } from "../src/server/webApp.ts";

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

describe("assetHandler", () => {
  const files: Record<string, string> = {
    "dist/index.html": "<html></html>",
    "dist/assets/app-1a2b.js": "console.log(1)",
    "dist/manifest.webmanifest": "{}",
    "other/secret.txt": "not served",
  };
  const app = new Hono();
  app.use(
    "*",
    assetHandler(Object.keys(files), (key) => bytes(files[key] ?? "")),
  );
  app.get("/api/ping", (c) => c.text("pong"));

  it("serves / as index.html and files by path, with their types", async () => {
    const index = await app.request("/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await index.text()).toBe("<html></html>");
    const script = await app.request("/assets/app-1a2b.js");
    expect(script.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(await script.text()).toBe("console.log(1)");
    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json");
  });

  it("passes on anything that is not a web file", async () => {
    expect(await (await app.request("/api/ping")).text()).toBe("pong");
    expect((await app.request("/missing.js")).status).toBe(404);
    expect((await app.request("/../other/secret.txt")).status).toBe(404);
    expect((await app.request("/", { method: "POST" })).status).toBe(404);
  });

  it("answers HEAD without a body", async () => {
    const head = await app.request("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("login shell PATH", () => {
  it("finds PATH between the marks, whatever the shell printed around it", () => {
    expect(extractPath("Welcome!\n__REDPAW_PATH__/opt/homebrew/bin:/usr/bin__REDPAW_PATH__")).toBe(
      "/opt/homebrew/bin:/usr/bin",
    );
    expect(extractPath("no marks here")).toBeNull();
    expect(extractPath("__REDPAW_PATH____REDPAW_PATH__")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("reads PATH from a real shell", () => {
    expect(loginShellPath("/bin/sh")?.split(":")).toContain("/usr/bin");
  });

  it("puts the login entries first and drops repeats and empty entries", () => {
    expect(mergePaths("/opt/homebrew/bin:/usr/bin:", "/usr/bin:/bin::/sbin", ":")).toBe(
      "/opt/homebrew/bin:/usr/bin:/bin:/sbin",
    );
  });
});

describe("port in config.json", () => {
  it("keeps a valid port and leaves the key out otherwise", () => {
    expect(normaliseConfig({ port: 5000 }).port).toBe(5000);
    for (const port of [0, 70000, 4317.5, "4317", null]) {
      expect(Object.hasOwn(normaliseConfig({ port }), "port")).toBe(false);
    }
  });
});
