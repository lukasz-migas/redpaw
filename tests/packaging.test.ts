import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { normaliseConfig } from "../src/server/config.ts";
import { extractPath, loginShellPath, mergePaths } from "../src/server/loginPath.ts";
import { assetHandler, CONTENT_SECURITY_POLICY, webApp, withPolicy } from "../src/server/webApp.ts";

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
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(await head.text()).toBe("");
  });

  it("answers a single byte range with its part, as a video needs", async () => {
    const part = async (range: string) => {
      const response = await app.request("/assets/app-1a2b.js", { headers: { range } });
      return [response.status, response.headers.get("content-range"), await response.text()];
    };
    // "console.log(1)" is 14 bytes
    expect(await part("bytes=0-6")).toEqual([206, "bytes 0-6/14", "console"]);
    expect(await part("bytes=8-")).toEqual([206, "bytes 8-13/14", "log(1)"]);
    expect(await part("bytes=-3")).toEqual([206, "bytes 11-13/14", "(1)"]);
    expect(await part("bytes=8-99")).toEqual([206, "bytes 8-13/14", "log(1)"]);
    expect(await part("bytes=14-")).toEqual([416, "bytes */14", ""]);
    // several ranges, or one that is not valid, get the whole file
    expect(await part("bytes=0-1,4-5")).toEqual([200, null, "console.log(1)"]);
    expect(await part("bytes=5-2")).toEqual([200, null, "console.log(1)"]);
  });
});

describe("Content-Security-Policy of the web app", () => {
  it("allows only the app's own scripts and GitHub's image hosts", () => {
    const directives = Object.fromEntries(
      CONTENT_SECURITY_POLICY.split("; ").map((directive) => {
        const [name, ...sources] = directive.split(" ");
        return [name, sources];
      }),
    );
    expect(directives["script-src"]).toEqual(["'self'"]);
    expect(directives["default-src"]).toEqual(["'self'"]);
    expect(directives["img-src"]).toEqual([
      "'self'",
      "data:",
      "blob:",
      "https://github.com",
      "https://*.githubusercontent.com",
    ]);
    expect(directives["object-src"]).toEqual(["'none'"]);
    expect(directives["frame-ancestors"]).toEqual(["'none'"]);
  });

  it("is sent with the embedded files, and not with what the API answers", async () => {
    const app = new Hono();
    app.use(
      "*",
      withPolicy(
        assetHandler(["dist/index.html"], () => new TextEncoder().encode("<html></html>").buffer as ArrayBuffer),
      ),
    );
    app.get("/api/ping", (c) => c.text("pong"));
    expect((await app.request("/")).headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect((await app.request("/", { method: "HEAD" })).headers.get("content-security-policy")).toBe(
      CONTENT_SECURITY_POLICY,
    );
    const api = await app.request("/api/ping");
    expect(await api.text()).toBe("pong");
    expect(api.headers.get("content-security-policy")).toBeNull();
  });

  it("is sent with the files of a dist folder on disk", async () => {
    const dist = mkdtempSync(path.join(tmpdir(), "redpaw-dist-"));
    try {
      writeFileSync(path.join(dist, "index.html"), "<html></html>");
      writeFileSync(path.join(dist, "theme-init.js"), "// theme");
      const handler = webApp(dist);
      if (!handler) throw new Error("No handler for the dist folder");
      const app = new Hono();
      app.use("*", handler);
      app.get("/api/ping", (c) => c.text("pong"));
      const index = await app.request("/");
      expect(await index.text()).toBe("<html></html>");
      expect(index.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      const script = await app.request("/theme-init.js");
      expect(script.headers.get("content-type")).toMatch(/javascript/);
      expect(script.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect((await app.request("/api/ping")).headers.get("content-security-policy")).toBeNull();
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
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
