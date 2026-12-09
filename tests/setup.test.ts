import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rootStatus } from "../src/server/git.ts";
import { setupTools, suggestFolders } from "../src/server/setup.ts";
import type { SetupTools } from "../src/shared/types.ts";
import { rootNote, setupChecks } from "../src/web/components/SetupPanel.tsx";

/** Temp folders made by a test, removed after it. */
const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Make `folder/name/.git` for each name, so each looks like a clone. */
function clones(folder: string, names: string[]): void {
  for (const name of names) mkdirSync(path.join(folder, name, ".git"), { recursive: true });
}

/** A folder holding stand-ins for the given commands, each running `script`. */
function fakeBin(commands: Record<string, string>): string {
  const dir = tempDir("redpaw-bin-");
  for (const [command, script] of Object.entries(commands)) {
    writeFileSync(path.join(dir, command), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(dir, command), 0o755);
  }
  return dir;
}

describe("suggestFolders", () => {
  it("lists the common folders that hold clones, with a count, each folder once", async () => {
    const home = tempDir("redpaw-home-");
    clones(path.join(home, "Documents", "GitHub"), ["a", "b", ".hidden"]);
    mkdirSync(path.join(home, "Documents", "GitHub", "not-a-repo"));
    mkdirSync(path.join(home, "code")); // no clones
    symlinkSync(path.join(home, "Documents", "GitHub"), path.join(home, "dev")); // same folder again
    clones(path.join(home, "projects"), ["c"]);

    expect(await suggestFolders(home)).toEqual([
      { path: path.join(home, "Documents", "GitHub"), repos: 2 },
      { path: path.join(home, "projects"), repos: 1 },
    ]);
  });

  it("finds nothing in an empty home folder", async () => {
    expect(await suggestFolders(tempDir("redpaw-home-"))).toEqual([]);
  });
});

describe("setupTools", () => {
  const offline = () =>
    vi.stubGlobal("fetch", async () => {
      throw new Error("connection refused");
    });

  it("says when git and gh are missing", async () => {
    offline();
    vi.stubEnv("PATH", "/nonexistent");
    expect(await setupTools()).toMatchObject({ git: false, gh: false, ghLoggedIn: false });
  });

  it("tells gh installed from gh logged in", async () => {
    offline();
    vi.stubEnv("PATH", fakeBin({ git: "exit 0", gh: '[ "$1" = auth ] && exit 1; exit 0' }));
    expect(await setupTools()).toMatchObject({ git: true, gh: true, ghLoggedIn: false });

    vi.stubEnv("PATH", fakeBin({ git: "exit 0", gh: "echo token" }));
    expect(await setupTools()).toMatchObject({ git: true, gh: true, ghLoggedIn: true });
  });
});

describe("setupChecks", () => {
  const status = (changes: Partial<SetupTools>): SetupTools => ({
    git: true,
    gh: true,
    ghLoggedIn: true,
    ai: { claude: false, codex: false, copilot: false, ollama: false, ollamaModels: [] },
    ...changes,
  });

  it("marks missing required tools as bad and missing AI CLIs as optional", () => {
    expect(setupChecks(status({})).map((check) => check.tone)).toEqual(["ok", "ok", "off"]);
    expect(setupChecks(status({ git: false, gh: false, ghLoggedIn: false })).map((check) => check.tone)).toEqual([
      "bad",
      "bad",
      "off",
    ]);
  });

  it("asks for gh auth login when gh is installed but logged out, and says so on the icon", () => {
    const gh = setupChecks(status({ ghLoggedIn: false }))[1];
    expect(gh?.text).toContain("gh auth login");
    expect(gh?.state).toBe("Not logged in");
    expect(setupChecks(status({ gh: false, ghLoggedIn: false }))[1]?.state).toBe("Not found");
  });

  it("names the AI CLIs found", () => {
    const ai = { claude: true, codex: false, copilot: true, ollama: false, ollamaModels: [] };
    expect(setupChecks(status({ ai }))[2]?.text).toContain("Claude, Copilot");
  });
});

describe("rootStatus", () => {
  it("counts the clones directly inside a folder", async () => {
    const root = tempDir("redpaw-root-");
    clones(root, ["a", "b"]);
    expect(await rootStatus(root)).toEqual({ path: root, repos: 2, problem: null });
  });

  it("says why a folder shows no repos", async () => {
    const root = tempDir("redpaw-root-");
    expect((await rootStatus(path.join(root, "typo"))).problem).toBe("Folder not found.");
    writeFileSync(path.join(root, "file"), "");
    expect((await rootStatus(path.join(root, "file"))).problem).toBe("Not a folder.");
    expect((await rootStatus(root)).problem).toBe("No git repositories directly inside.");
    // a clone added in place of the folder that holds it
    clones(root, ["repo"]);
    expect((await rootStatus(path.join(root, "repo"))).problem).toContain("is a repository itself");
  });

  it("leaves out the clones removed from the board, and says when that is all of them", async () => {
    const root = tempDir("redpaw-root-");
    clones(root, ["a", "b"]);
    expect(await rootStatus(root, [path.join(root, "a")])).toEqual({ path: root, repos: 1, problem: null });
    const all = await rootStatus(root, [path.join(root, "a"), path.join(root, "b")]);
    expect(all.repos).toBe(0);
    expect(all.problem).toContain("removed from the board");
  });
});

describe("rootNote", () => {
  it("gives the repo count, or the problem in red", () => {
    expect(rootNote({ path: "/x", repos: 1, problem: null })).toEqual({ tone: "ok", text: "1 repo" });
    expect(rootNote({ path: "/x", repos: 3, problem: null })).toEqual({ tone: "ok", text: "3 repos" });
    expect(rootNote({ path: "/x", repos: 0, problem: "Folder not found." })).toEqual({
      tone: "bad",
      text: "Folder not found.",
    });
  });
});
