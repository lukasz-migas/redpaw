/**
 * AI providers for summaries (ADR 0011). A provider turns instructions and material into text and
 * nothing else: it gets no tools, and the material goes in as data, never on a command line.
 */

import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { effectiveEffort } from "../shared/ai.ts";
import {
  AI_EFFORTS,
  type AiChoice,
  type AiEffort,
  type AiStatus,
  CLAUDE_MODELS,
  type ClaudeModelId,
  CODEX_MODELS,
  COPILOT_MODELS,
  type CodexModelId,
  type CopilotModelId,
} from "../shared/types.ts";
import { commandText, noteCommand, ShortenedError } from "./history.ts";

export interface AiProvider {
  /** Shown next to a summary, for example "Claude". */
  label: string;
  /** Answer the instructions about the material. Rejects with a readable reason. */
  complete(instructions: string, material: string): Promise<string>;
}

const OLLAMA = "http://127.0.0.1:11434";
const CLI_TIMEOUT = 180_000;
const OLLAMA_TIMEOUT = 300_000;

/** The size of what was sent, for a recorded command; the text itself is never recorded. */
const sizeOf = (text: string): string => `${text.length.toLocaleString("en-US")} characters`;

/**
 * Why a CLI failed. The page gets what it said, stderr first, then stdout; the action history only
 * the first line of that. A CLI whose stderr is a `transcript` of the whole session, prompt and
 * material included (codex), is only taken at its own `ERROR:` lines, for both.
 */
function cliError(
  command: string,
  code: number | null,
  stdout: string,
  stderr: string,
  transcript: boolean,
): ShortenedError {
  const fallback = code === 0 ? `${command} gave no answer` : `${command} exited with code ${code}`;
  if (transcript) {
    const errors = stderr
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("ERROR:"));
    const said = errors.length > 0 ? errors.join("\n").slice(0, 500) : fallback;
    return new ShortenedError(said, said);
  }
  const said = (stderr.trim() || stdout.trim()).slice(0, 500);
  if (!said) return new ShortenedError(fallback, fallback);
  const first = said.split("\n", 1)[0]?.trim().slice(0, 300) || fallback;
  return new ShortenedError(said, first);
}

/**
 * Run an AI CLI once, outside any project so there are no project files or instructions to pick
 * up, with `input` on stdin. Resolves with what it printed; rejects with what it said on failure.
 * Inside an action, the command line and the full `instructions` are noted in the action history
 * (ADR 0019).
 */
function runCli(
  name: string,
  command: string,
  args: string[],
  input: string,
  instructions: string,
  transcript = false,
): Promise<string> {
  const done = noteCommand(() => `${commandText(command, args)} < stdin (${sizeOf(input)})`, instructions);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { cwd: os.tmpdir(), timeout: CLI_TIMEOUT });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.on("error", () => {
      done(false);
      reject(new Error(`Could not start the ${command} CLI. Is it installed?`));
    });
    child.on("close", (code, signal) => {
      const ok = !signal && code === 0 && output.trim() !== "";
      done(ok);
      if (signal) reject(new Error(`${name} took too long and was stopped`));
      else if (!ok) reject(cliError(command, code, output, errors, transcript));
      else resolve(output.trim());
    });
    child.stdin.on("error", () => undefined); // the close handler reports a process that died early
    child.stdin.end(input);
  });
}

/**
 * The claude CLI, run once per summary with the user's own login. All tools, MCP servers, skills
 * and other customisations (hooks, plugins, CLAUDE.md) are off, so text inside the material cannot
 * make it do anything.
 */
function claude(model: ClaudeModelId, effort: AiEffort): AiProvider {
  return {
    label: `Claude ${CLAUDE_MODELS[model]}${effortLabel(effort)}`,
    complete: (instructions, material) =>
      runCli(
        "Claude",
        "claude",
        [
          "--print",
          ...["--tools", ""],
          "--strict-mcp-config",
          "--safe-mode",
          "--disable-slash-commands",
          "--no-session-persistence",
          ...["--system-prompt", instructions],
          ...["--output-format", "text"],
          ...["--model", model],
          ...(effort === "default" ? [] : ["--effort", effort]),
        ],
        material,
        instructions,
      ),
  };
}

/**
 * Codex features that give the model a way to act: running code, apps, plugins, skills, browsers and
 * agents. Codex has no switch for "no tools", so this is a list of what to turn off: check
 * `codex features list` for new ones when codex is updated.
 */
const CODEX_FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "code_mode_host",
  "apps",
  "plugins",
  "remote_plugin",
  "hooks",
  "multi_agent",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_browser",
  "in_app_local_automation",
  "computer_use",
  "image_generation",
  "view_image",
  "goals",
  "sleep_tool",
  "skill_search",
  "skill_mcp_dependency_install",
  "tool_suggest",
];

/**
 * The features to turn off that the installed codex knows: it stops at a name it does not know, and
 * a codex too old to know a feature does not have it. Asked before each run, since codex may be
 * updated while the server runs. All of them when codex cannot say, so that nothing is left on.
 */
function codexFeaturesOff(): Promise<string[]> {
  const done = noteCommand(() => commandText("codex", ["features", "list"]));
  return new Promise((resolve) => {
    const options = { cwd: os.tmpdir(), timeout: 10_000 };
    const child = execFile("codex", ["features", "list"], options, (error, stdout) => {
      done(!error);
      const known = new Set(stdout.split("\n").map((line) => line.split(/\s+/)[0]));
      // an answer that does not name the shell tool is not a list of features
      const listed = !error && known.has("shell_tool");
      resolve(listed ? CODEX_FEATURES_OFF.filter((feature) => known.has(feature)) : CODEX_FEATURES_OFF);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(); // nothing to read, so nothing waits for it
  });
}

/**
 * The codex CLI, run once per summary with the user's own login. The user's config (and with it
 * MCP servers), rules, AGENTS.md files, web search and every tool that runs code are off, the
 * sandbox is read-only and nothing is saved. The instructions are the prompt; codex appends the
 * material from stdin to them as a `<stdin>` block.
 */
function codex(model: CodexModelId, effort: AiEffort): AiProvider {
  return {
    label: `Codex ${CODEX_MODELS[model]}${effortLabel(effort)}`,
    complete: async (instructions, material) =>
      runCli(
        "Codex",
        "codex",
        [
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--ignore-rules",
          ...["--sandbox", "read-only"],
          ...["--color", "never"],
          ...(await codexFeaturesOff()).flatMap((feature) => ["--disable", feature]),
          ...["-c", 'web_search="disabled"'],
          ...["-c", "project_doc_max_bytes=0"],
          ...["--model", model],
          ...(effort === "default" ? [] : ["-c", `model_reasoning_effort="${effort}"`]),
          instructions,
        ],
        material,
        instructions,
        true, // codex writes the whole session to stderr
      ),
  };
}

/**
 * The copilot CLI, run once per summary with the user's own login. The model sees no tools (built-in
 * or from MCP servers), every kind of tool request is denied anyway, and custom instructions are not
 * loaded. Copilot has no separate system prompt, so instructions and material go in together on
 * stdin, with the material marked off.
 */
function copilot(model: CopilotModelId, effort: AiEffort): AiProvider {
  return {
    label: `Copilot ${COPILOT_MODELS[model]}${effortLabel(effort)}`,
    complete: (instructions, material) =>
      runCli(
        "Copilot",
        "copilot",
        [
          "--silent",
          "--available-tools=none",
          ...["shell", "write", "read", "url", "memory"].map((kind) => `--deny-tool=${kind}`),
          "--no-custom-instructions",
          "--disable-builtin-mcps",
          "--no-ask-user",
          "--disallow-temp-dir",
          "--no-auto-update",
          ...["--stream", "off"],
          "--no-color",
          ...["--model", model],
          ...(effort === "default" ? [] : ["--reasoning-effort", effort]),
        ],
        `${instructions}\n\n<material>\n${material}\n</material>`,
        instructions,
      ),
  };
}

/** A model run by a local Ollama server. Nothing leaves the machine. */
function ollama(model: string, effort: AiEffort): AiProvider {
  // "think" takes true or false for any thinking model, and a level for some
  const think = effort === "default" ? undefined : effort === "on" ? true : effort === "off" ? false : effort;
  return {
    label: `Ollama ${model}${effortLabel(effort)}`,
    async complete(instructions, material) {
      // the instructions and material go in the body, which is never recorded; only their size is
      const done = noteCommand(
        () =>
          `POST ${OLLAMA}/api/generate model=${model}${think === undefined ? "" : ` think=${think}`} (${sizeOf(instructions + material)})`,
        instructions,
      );
      try {
        const response = await fetch(`${OLLAMA}/api/generate`, {
          method: "POST",
          body: JSON.stringify({ model, system: instructions, prompt: material, stream: false, think }),
          signal: AbortSignal.timeout(OLLAMA_TIMEOUT),
        }).catch(() => {
          throw new Error("Ollama did not answer. Is it running?");
        });
        const body = (await response.json().catch(() => null)) as { response?: string; error?: string } | null;
        if (!response.ok || !body?.response?.trim()) {
          throw new Error(body?.error ?? `Ollama responded ${response.status}`);
        }
        done(true);
        return body.response.trim();
      } catch (error) {
        done(false);
        throw error;
      }
    },
  };
}

/** The provider chosen in the settings for one feature, or null when it is off or not fully set up. */
export function aiProvider(choice: AiChoice): AiProvider | null {
  const effort = effectiveEffort(choice);
  if (choice.provider === "claude") return claude(choice.claudeModel, effort);
  if (choice.provider === "codex") return codex(choice.codexModel, effort);
  if (choice.provider === "copilot") return copilot(choice.copilotModel, effort);
  if (choice.provider === "ollama" && choice.ollamaModel) return ollama(choice.ollamaModel, effort);
  return null;
}

/** ", high effort" after the name of a provider, or nothing for the default. */
function effortLabel(effort: AiEffort): string {
  if (effort === "default") return "";
  if (effort === "on" || effort === "off") return `, thinking ${effort}`;
  return `, ${AI_EFFORTS[effort].toLowerCase()} effort`;
}

/** Whether a CLI is installed: it answers `--version`. */
function hasCli(command: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(command, ["--version"], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

/** Which providers this machine has, for the settings dialog. */
export async function aiStatus(): Promise<AiStatus> {
  const [hasClaude, hasCodex, hasCopilot, models] = await Promise.all([
    hasCli("claude"),
    hasCli("codex"),
    hasCli("copilot"),
    fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2_000) })
      .then(async (response) => ((await response.json()) as { models?: { name: string }[] }).models ?? null)
      .catch(() => null),
  ]);
  return {
    claude: hasClaude,
    codex: hasCodex,
    copilot: hasCopilot,
    ollama: models !== null,
    ollamaModels: (models ?? []).map((model) => model.name),
  };
}
