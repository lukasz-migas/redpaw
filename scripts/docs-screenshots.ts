/** Capture the built app with sample data and refresh the website's WebP screenshots. */

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createScreenshotServer } from "./docs-screenshot-fixture.ts";

interface Capture {
  name: string;
  route: string;
  ready: string;
  prepare?: string;
  prepared?: string;
}

const pull = "/pull/example-team/field-notes/42";
const captures: Capture[] = [
  { name: "board", route: "/", ready: "Failing on default branch" },
  {
    name: "worktrees",
    route: "/repo/example-team%2Ffield-notes?tab=worktrees",
    ready: "Commit 3 files",
    prepared: "Boolean(document.querySelector('diffs-container')?.shadowRoot?.querySelector('pre'))",
  },
  { name: "reviews", route: pull, ready: "Review and merge" },
  {
    name: "diffs",
    route: pull,
    ready: "Files changed",
    prepare: `(async () => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((item) => item.textContent.startsWith("Files changed"));
      if (!tab) return false;
      tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      await new Promise(requestAnimationFrame);
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent.trim() === "Side by side");
      const expand = document.querySelector('button[aria-label="Expand all"]');
      if (!button || !expand) return false;
      button.click();
      expand.click();
      return true;
    })()`,
    prepared: `(() => {
      const heading = [...document.querySelectorAll("h2")].find((item) => item.textContent.startsWith("Files changed"));
      const split = [...document.querySelectorAll('button[aria-pressed="true"]')].some((item) => item.textContent.trim() === "Side by side");
      if (!heading || heading.closest('[hidden]') || !split || !document.querySelector('diffs-container')?.shadowRoot?.querySelector('pre')) return false;
      scrollTo(0, heading.getBoundingClientRect().top + scrollY - 65);
      return true;
    })()`,
  },
  { name: "ci", route: "/run/example-team/field-notes/50", ready: "Passed on rerun" },
  { name: "releases", route: "/releases", ready: "blocked by upstream" },
  { name: "activity", route: "/activity", ready: "Restore drafts when returning to a workspace" },
  {
    name: "ai",
    route: "/",
    ready: "Needs attention",
    prepare: `document.querySelector('button[aria-label="Settings"]')?.click()`,
    prepared: `(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return false;
      if (dialog.innerText.includes("Summaries")) return dialog.innerText.includes("llama3.2");
      [...dialog.querySelectorAll("button")].find((item) => item.textContent.trim() === "AI")?.click();
      return false;
    })()`,
  },
  {
    name: "access",
    route: "/",
    ready: "Needs attention",
    prepare: `document.querySelector('button[aria-label="Remote access"]')?.click()`,
    prepared: `document.querySelector('[role="dialog"]')?.innerText.includes("iPhone, Safari")`,
  },
];
const shots = (["light", "dark"] as const).flatMap((theme) =>
  captures.map((capture) => ({ ...capture, theme, file: `${capture.name}-${theme}` })),
);

interface ProtocolResponse {
  id: number;
  result?: unknown;
  error?: { message: string };
}

function devTools(socket: WebSocket) {
  let sequence = 0;
  const pending = new Map<number, (message: ProtocolResponse) => void>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as ProtocolResponse;
    pending.get(message.id)?.(message);
  });

  return function send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome did not answer ${method}`));
      }, 12_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result as T);
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  };
}

async function waitFor(check: () => Promise<unknown>, message: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(message);
}

const root = new URL("../", import.meta.url);
const dist = new URL("dist/", root);
const build = fileURLToPath(new URL("build/", root));
const output = fileURLToPath(new URL("site/media/", root));
const defaultChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executable = process.env.REDPAW_CHROME ?? (existsSync(defaultChrome) ? defaultChrome : "google-chrome");
if (!existsSync(new URL("index.html", dist))) throw new Error("Missing app build. Run just docs-screenshots.");
execFileSync("cwebp", ["-version"], { stdio: "ignore" });
await mkdir(build, { recursive: true });
const staging = await mkdtemp(join(build, "docs-screenshots-"));
const profile = join(staging, "browser");
const server = createScreenshotServer(dist);
const chrome = spawn(
  executable,
  [
    "--headless",
    "--no-first-run",
    "--disable-background-networking",
    "--disable-back-forward-cache",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);
let browserError: Error | undefined;
chrome.on("error", (error) => {
  browserError = error;
});
let socket: WebSocket | undefined;
try {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let port: string | undefined;
  await waitFor(async () => {
    if (browserError || chrome.exitCode !== null) {
      throw new Error("Could not start Chrome. Set REDPAW_CHROME to a Chrome or Chromium executable.", {
        cause: browserError,
      });
    }
    const debuggerAddress = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    port = debuggerAddress.split("\n")[0];
    return port;
  }, "Chrome did not start its debugging endpoint");
  const tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
    type: string;
    webSocketDebuggerUrl: string;
  }[];
  const page = tabs.find((tab) => tab.type === "page");
  if (!page) throw new Error("Chrome did not open a capture tab");
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open", { signal: AbortSignal.timeout(10_000) });
  const send = devTools(socket);

  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 875, deviceScaleFactor: 2, mobile: false });
  async function evaluate(expression: string): Promise<unknown> {
    const result = await send<{
      result: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }

  for (const { file, route, ready, prepare, prepared, theme } of shots) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    const pageUrl = `${origin}/?screenshot=${file}#${route}`;
    const result = await send<{ errorText?: string }>("Page.navigate", { url: pageUrl });
    if (result.errorText) throw new Error(`${file}: ${result.errorText}`);
    await waitFor(async () => {
      const error = await evaluate("document.documentElement?.dataset.captureError");
      if (error) throw new Error(`${file}: ${error}`);
      return evaluate(
        `location.href === ${JSON.stringify(pageUrl)} && document.documentElement.classList.contains("dark") === ${theme === "dark"} && document.body?.innerText.includes(${JSON.stringify(ready)})`,
      );
    }, `${file}: expected the ${theme} theme and "${ready}"`).catch(async (error: unknown) => {
      const visible = await evaluate("document.body?.innerText.slice(0, 900)");
      console.error(visible);
      throw error;
    });
    if (prepare && (await evaluate(prepare)) === false) throw new Error(`${file}: could not prepare the screen`);
    if (prepared) await waitFor(() => evaluate(prepared), `${file}: the capture state did not render`);
    await evaluate(
      "document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))",
    );
    const screenshot = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    const png = join(staging, `${file}.png`);
    await writeFile(png, Buffer.from(screenshot.data, "base64"));
    execFileSync("cwebp", ["-quiet", "-lossless", "-z", "6", png, "-o", join(staging, `${file}.webp`)]);
    console.log(`Captured ${file}`);
  }
  await mkdir(output, { recursive: true });
  for (const { file } of shots) await rename(join(staging, `${file}.webp`), join(output, `${file}.webp`));
  console.log(`Refreshed ${shots.length} screenshots in site/media/`);
} finally {
  socket?.close();
  server.close();
  server.closeAllConnections();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, "exit");
    chrome.kill();
    await exited;
  }
  await rm(staging, { recursive: true, force: true });
}
