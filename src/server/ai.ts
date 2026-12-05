/**
 * AI providers for summaries (ADR 0011). A provider turns instructions and material into text and
 * nothing else: it gets no tools, and the material goes in as data, never on a command line.
 */

import { execFile, spawn } from "node:child_process";
import os from "node:os";
import type { AiStatus, Config } from "../shared/types.ts";

export interface AiProvider {
  /** Shown next to a summary, for example "Claude". */
  label: string;
  /** Answer the instructions about the material. Rejects with a readable reason. */
  complete(instructions: string, material: string): Promise<string>;
}

const OLLAMA = "http://127.0.0.1:11434";
const CLAUDE_TIMEOUT = 180_000;
const OLLAMA_TIMEOUT = 300_000;

/**
 * The claude CLI, run once per summary with the user's own login. All tools, MCP servers, skills
 * and other customisations (hooks, plugins, CLAUDE.md) are off, so text inside the material cannot
 * make it do anything.
 */
const claude: AiProvider = {
  label: "Claude",
  complete: (instructions, material) =>
    new Promise<string>((resolve, reject) => {
      const args = [
        "--print",
        ...["--tools", ""],
        "--strict-mcp-config",
        "--safe-mode",
        "--disable-slash-commands",
        "--no-session-persistence",
        ...["--system-prompt", instructions],
        ...["--output-format", "text"],
        ...["--model", "sonnet"],
      ];
      // run outside any project, so there are no project files or instructions to pick up
      const child = spawn("claude", args, { cwd: os.tmpdir(), timeout: CLAUDE_TIMEOUT });
      let output = "";
      let errors = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (errors += chunk));
      child.on("error", () => reject(new Error("Could not start the claude CLI. Is it installed?")));
      child.on("close", (code, signal) => {
        if (signal) reject(new Error("Claude took too long and was stopped"));
        else if (code !== 0 || !output.trim()) {
          reject(new Error((errors.trim() || output.trim() || `claude exited with code ${code}`).slice(0, 500)));
        } else resolve(output.trim());
      });
      child.stdin.on("error", () => undefined); // the close handler reports a process that died early
      child.stdin.end(material);
    }),
};

/** A model run by a local Ollama server. Nothing leaves the machine. */
function ollama(model: string): AiProvider {
  return {
    label: `Ollama ${model}`,
    async complete(instructions, material) {
      const response = await fetch(`${OLLAMA}/api/generate`, {
        method: "POST",
        body: JSON.stringify({ model, system: instructions, prompt: material, stream: false }),
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT),
      }).catch(() => {
        throw new Error("Ollama did not answer. Is it running?");
      });
      const body = (await response.json().catch(() => null)) as { response?: string; error?: string } | null;
      if (!response.ok || !body?.response?.trim()) {
        throw new Error(body?.error ?? `Ollama responded ${response.status}`);
      }
      return body.response.trim();
    },
  };
}

/** The provider chosen in the settings, or null when summaries are off or not fully set up. */
export function aiProvider(config: Config): AiProvider | null {
  if (config.ai === "claude") return claude;
  if (config.ai === "ollama" && config.ollamaModel) return ollama(config.ollamaModel);
  return null;
}

/** Which providers this machine has, for the settings dialog. */
export async function aiStatus(): Promise<AiStatus> {
  const [hasClaude, models] = await Promise.all([
    new Promise<boolean>((resolve) => {
      execFile("claude", ["--version"], { timeout: 10_000 }, (error) => resolve(!error));
    }),
    fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2_000) })
      .then(async (response) => ((await response.json()) as { models?: { name: string }[] }).models ?? null)
      .catch(() => null),
  ]);
  return { claude: hasClaude, ollama: models !== null, ollamaModels: (models ?? []).map((model) => model.name) };
}
