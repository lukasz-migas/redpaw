import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AiProvider, aiProvider, aiStatus } from "../src/server/ai.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import {
  COMMIT_DIFF_BUDGET,
  commitMaterial,
  parseCommitMessage,
  pullMaterial,
  runMaterial,
  summarise,
  summaryKey,
  withUserInstructions,
} from "../src/server/summaries.ts";
import type { JobReport, PullDetail, RunDetail } from "../src/shared/types.ts";
import { MAX_INSTRUCTIONS } from "../src/shared/types.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Put a stand-in for the claude CLI first on the PATH. */
function fakeClaude(script: string): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-claude-"));
  writeFileSync(path.join(dir, "claude"), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(dir, "claude"), 0o755);
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
}

describe("settings", () => {
  const choice = (input: unknown) => normaliseConfig({ commitAi: input }).commitAi;

  it("keeps each AI feature off unless a known provider is chosen", () => {
    expect(normaliseConfig({})).toMatchObject({
      summaryAi: { provider: "none", claudeModel: "sonnet", ollamaModel: "" },
      commitAi: { provider: "none", claudeModel: "sonnet", ollamaModel: "" },
    });
    expect(choice({ provider: "gpt", ollamaModel: "llama3.2; rm -rf ~", claudeModel: "gpt-5" })).toEqual({
      provider: "none",
      claudeModel: "sonnet",
      ollamaModel: "",
    });
    expect(choice({ provider: "ollama", ollamaModel: "hf.co/user/model:Q4" })).toMatchObject({
      provider: "ollama",
      ollamaModel: "hf.co/user/model:Q4",
    });
    expect(aiProvider(choice({}))).toBeNull();
    expect(aiProvider(choice({ provider: "ollama" }))).toBeNull(); // no model chosen yet
    expect(aiProvider(choice({ provider: "claude" }))?.label).toBe("Claude Sonnet");
    expect(aiProvider(choice({ provider: "claude", claudeModel: "haiku" }))?.label).toBe("Claude Haiku");
  });

  it("reads the summary provider of settings saved before each feature had its own", () => {
    const old = normaliseConfig({ ai: "ollama", ollamaModel: "llama3.2" });
    expect(old.summaryAi).toEqual({ provider: "ollama", claudeModel: "sonnet", ollamaModel: "llama3.2" });
    expect(old.commitAi.provider).toBe("none");
  });

  it("keeps instructions short", () => {
    const long = normaliseConfig({ pullInstructions: `  ${"x".repeat(5000)}  `, runInstructions: 4 });
    expect(long.pullInstructions).toHaveLength(MAX_INSTRUCTIONS);
    expect(long.runInstructions).toBe("");
  });

  it("splits a commit message into title and body", () => {
    expect(parseCommitMessage("```text\nTitle: Fix the parser\n\nIt broke on tabs.\n```")).toEqual({
      title: "Fix the parser",
      body: "It broke on tabs.",
    });
    expect(parseCommitMessage("  Bump version  ")).toEqual({ title: "Bump version", body: "" });
  });

  it("sends commit diffs that fit and names the rest", () => {
    const material = commitMaterial([
      { path: "a.ts", kind: "modified", patch: "diff --git a/a.ts b/a.ts\n+x" },
      { path: "big.json", kind: "added", patch: "x".repeat(COMMIT_DIFF_BUDGET + 1) },
      { path: "logo.png", kind: "added", patch: "" },
    ]);
    expect(material).toContain("+x");
    expect(material).toContain("big.json (added)\nlogo.png (added)");
    expect(material.length).toBeLessThan(1000);
  });

  it("adds the user's instructions after the built-in ones", () => {
    expect(withUserInstructions("Built in.", "  ")).toBe("Built in.");
    expect(withUserInstructions("Built in.", "Answer in German.")).toBe(
      "Built in.\n\nThe maintainer also asks:\nAnswer in German.",
    );
  });
});

describe("claude provider", () => {
  const claude = aiProvider(normaliseConfig({ commitAi: { provider: "claude" } }).commitAi) as AiProvider;

  it("passes the material on stdin and switches every tool off", async () => {
    // answers with its arguments, one per line, and then what it was sent
    fakeClaude('for arg in "$@"; do echo "arg:$arg"; done; echo "stdin:$(cat)"');
    const lines = (await claude.complete("Summarise this.", "the --model opus diff")).split("\n");
    expect(lines.at(-1)).toBe("stdin:the --model opus diff");
    const args = lines.slice(0, -1).map((line) => line.slice(4));
    expect(args.slice(0, 3)).toEqual(["--print", "--tools", ""]);
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--safe-mode", "--disable-slash-commands"]));
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("Summarise this.");
    expect(args).not.toContain("the --model opus diff");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("runs the model chosen in the settings", async () => {
    fakeClaude('for arg in "$@"; do echo "$arg"; done; cat > /dev/null');
    const haiku = aiProvider(
      normaliseConfig({ commitAi: { provider: "claude", claudeModel: "haiku" } }).commitAi,
    ) as AiProvider;
    const args = (await haiku.complete("i", "m")).split("\n");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
  });

  it("reports what the CLI said when it fails", async () => {
    fakeClaude('cat > /dev/null; echo "Not logged in" >&2; exit 1');
    await expect(claude.complete("i", "m")).rejects.toThrow("Not logged in");
  });

  it("says so when the CLI is not installed", async () => {
    vi.stubEnv("PATH", "/nonexistent");
    await expect(claude.complete("i", "m")).rejects.toThrow("Could not start the claude CLI");
    vi.stubGlobal("fetch", async () => {
      throw new Error("connection refused");
    });
    expect(await aiStatus()).toEqual({ claude: false, ollama: false, ollamaModels: [] });
  });
});

describe("ollama provider", () => {
  const ollama = aiProvider(
    normaliseConfig({ commitAi: { provider: "ollama", ollamaModel: "llama3.2" } }).commitAi,
  ) as AiProvider;

  it("asks the local server and returns the answer", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ response: " A summary. \n" });
    });
    expect(ollama.label).toBe("Ollama llama3.2");
    expect(await ollama.complete("Summarise this.", "the diff")).toBe("A summary.");
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:11434/api/generate",
        body: { model: "llama3.2", system: "Summarise this.", prompt: "the diff", stream: false },
      },
    ]);
  });

  it("explains a server that is down or a model that is missing", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("connection refused");
    });
    await expect(ollama.complete("i", "m")).rejects.toThrow("Ollama did not answer");
    vi.stubGlobal("fetch", async () => Response.json({ error: "model 'llama3.2' not found" }, { status: 404 }));
    await expect(ollama.complete("i", "m")).rejects.toThrow("model 'llama3.2' not found");
  });

  it("lists the installed models for the settings dialog", async () => {
    fakeClaude("echo 2.1.0");
    vi.stubGlobal("fetch", async () => Response.json({ models: [{ name: "llama3.2:latest" }, { name: "qwen3:8b" }] }));
    expect(await aiStatus()).toEqual({ claude: true, ollama: true, ollamaModels: ["llama3.2:latest", "qwen3:8b"] });
  });
});

describe("summary material", () => {
  const file = (name: string, patch: string | null) => ({
    path: name,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch,
    url: "u",
  });
  const pull = {
    title: "Add the thing",
    headRef: "thing",
    baseRef: "main",
    body: "Because.",
    changedFiles: 5,
    files: [
      file("a.ts", "@@ -1 +1 @@\n-old\n+new"),
      file("huge.json", "x".repeat(80_000)),
      file("logo.png", null),
      file("b.ts", "@@ small"),
    ],
  } as unknown as PullDetail;

  it("sends the diff within a budget and names what was left out", () => {
    const material = pullMaterial(pull);
    expect(material).toContain("Pull request: Add the thing");
    expect(material).toContain("Description:\nBecause.");
    expect(material).toContain("File: a.ts (modified, +1 -0)\n@@ -1 +1 @@\n-old\n+new");
    expect(material).toContain("File: b.ts"); // a small file after a huge one still fits
    expect(material).toMatch(/Diff left out[^]*File: huge\.json[^]*File: logo\.png/);
    expect(material).toContain("1 more changed files are not listed.");
    expect(material.length).toBeLessThan(2_000);
  });

  it("describes the failed jobs of a run", () => {
    const failed = { id: 1, name: "tests", status: "completed", conclusion: "failure", url: "u" };
    const run = {
      workflowName: "CI",
      branch: "main",
      run: { title: "Fix parser", event: "push" },
      jobs: [failed, { ...failed, id: 2 }, { ...failed, id: 3, conclusion: "success" }],
    } as unknown as RunDetail;
    const report: JobReport = {
      job: {
        ...failed,
        steps: [
          {
            number: 3,
            name: "Run tests",
            status: "completed",
            conclusion: "failure",
            startedAt: null,
            completedAt: null,
          },
        ],
      },
      log: [{ text: "E   boom", error: true }],
      steps: [],
      logError: null,
      annotations: [{ level: "failure", title: null, message: "exit code 1", path: ".github", line: 7 }],
      tests: [{ source: "pytest", passed: 3, failed: 1, skipped: 0, failures: [{ name: "test_a", message: "boom" }] }],
    };
    const material = runMaterial(run, [report]);
    for (const text of [
      "Workflow: CI",
      "Job: tests",
      "Failed steps: Run tests",
      "pytest: 1 failed, 3 passed",
      "  test_a: boom",
      "exit code 1",
      "End of the log:\nE   boom",
      "1 more failed jobs are not shown.",
    ]) {
      expect(material).toContain(text);
    }
  });
});

describe("summarise", () => {
  it("keeps the answer, and shares one call between requests made at the same time", async () => {
    const cache = new Cache(":memory:");
    let calls = 0;
    const provider: AiProvider = {
      label: "Test model",
      complete: async (instructions, material) => {
        calls++;
        return `${instructions} / ${material}`;
      },
    };
    const key = summaryKey("pull", "Org/App", "f00");
    expect(key).toBe("summary:pull:org/app:f00");
    const [first, second] = await Promise.all([
      summarise(cache, key, provider, "i", "m"),
      summarise(cache, key, provider, "i", "m"),
    ]);
    expect(calls).toBe(1);
    expect(second).toBe(first);
    expect(first).toMatchObject({ text: "i / m", provider: "Test model" });
    expect(cache.get(key)).toEqual(first);
    await summarise(cache, key, provider, "i", "m2"); // asking again writes a new one
    expect(cache.get(key)).toMatchObject({ text: "i / m2" });
  });

  it("keeps nothing when the provider fails", async () => {
    const cache = new Cache(":memory:");
    const provider: AiProvider = {
      label: "Test model",
      complete: async () => {
        throw new Error("Not logged in");
      },
    };
    await expect(summarise(cache, "k", provider, "i", "m")).rejects.toThrow("Not logged in");
    expect(cache.get("k")).toBeNull();
  });
});
