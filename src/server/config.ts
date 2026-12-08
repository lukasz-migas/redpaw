/** User settings (JSON file) and the response cache (SQLite), both in one home folder. */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pinId } from "../shared/board.ts";
import {
  AI_EFFORTS,
  AI_PROVIDERS,
  type AiChoice,
  APP_NAME,
  type AttentionFilter,
  CLAUDE_MODELS,
  CODEX_MODELS,
  COPILOT_MODELS,
  type Config,
  DEFAULT_SHORTCUTS,
  EDITORS,
  FORGOTTEN_KINDS,
  INBOX_REASONS,
  type InboxReason,
  MAX_INSTRUCTIONS,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type Shortcuts,
  shortcutsClash,
  TERMINALS,
} from "../shared/types.ts";

/** "owner/name"; neither part may be "." or "..", which would change the path of a GitHub request. */
const SLUG_PATTERN = /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/;
/** An Ollama model name such as "llama3.2:3b" or "hf.co/user/model:Q4". */
const MODEL_PATTERN = /^[\w.:/-]{1,120}$/;
/** A key combo: optional modifiers, then one character or a key name such as "ArrowUp". */
const COMBO_PATTERN = /^(?:mod\+)?(?:alt\+)?(?:shift\+)?(?:[^\s+]|[A-Za-z][A-Za-z0-9]{1,19})$/;

let madePrivate = false;

/**
 * Folder holding config.json and cache.db, for this user only: the cache holds what private repos
 * show. Override with REDPAW_HOME; a folder named that way keeps the permissions it has.
 */
export function homeDir(): string {
  const custom = process.env.REDPAW_HOME;
  const dir = custom ?? path.join(os.homedir(), ".config", APP_NAME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!custom && !madePrivate) {
    madePrivate = true;
    try {
      chmodSync(dir, 0o700); // a folder made by an earlier version was readable by everyone
    } catch {
      // not ours to change; the files in it are still written for this user only
    }
  }
  return dir;
}

/**
 * Write a file whole, readable by this user only: the text goes to a file next to it that then
 * takes its place, so a crash in the middle leaves the old file, never half of the new one. A link
 * is followed: the file it points at is replaced, and the link stays.
 */
export function writePrivate(file: string, text: string): void {
  const target = existsSync(file) ? realpathSync(file) : file;
  const temp = `${target}.tmp`;
  const handle = openSync(temp, "w", 0o600);
  try {
    writeSync(handle, text);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temp, target);
}

/** True for a plain JSON object, the only shape a config can have. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSlug(value: unknown): value is string {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item !== "") : [];
}

/** Coerce untrusted input (file contents or a request body) into a valid Config. */
export function normaliseConfig(input: unknown): Config {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const pins = Array.isArray(raw.pins) ? raw.pins : [];
  const pinIds = new Set<string>();
  return {
    roots: [...new Set(strings(raw.roots).map((dir) => path.resolve(expandHome(dir))))],
    repos: [...new Set(strings(raw.repos).map((dir) => path.resolve(expandHome(dir))))],
    remoteOnly: [...new Set(strings(raw.remoteOnly).filter(isSlug))],
    hidden: [...new Set(strings(raw.hidden))],
    excluded: [...new Set(strings(raw.excluded).map((dir) => path.resolve(expandHome(dir))))],
    pins: pins.flatMap((pin) => {
      const p = (pin && typeof pin === "object" ? pin : {}) as Record<string, unknown>;
      if (!isSlug(p.slug) || typeof p.workflowId !== "number" || typeof p.branch !== "string") {
        return [];
      }
      // the same workflow and branch pinned twice would share an id, so unpinning one removed both
      const id = pinId(p.slug, p.workflowId, p.branch);
      if (pinIds.has(id)) return [];
      pinIds.add(id);
      return [
        {
          id,
          slug: p.slug,
          workflowId: p.workflowId,
          workflowName: typeof p.workflowName === "string" ? p.workflowName : String(p.workflowId),
          branch: p.branch,
        },
      ];
    }),
    editor: oneOf(EDITORS, raw.editor, "vscode"),
    terminal: oneOf(TERMINALS, raw.terminal, "terminal"),
    // settings saved before commit messages had their own provider kept the summary one at the top level
    summaryAi: aiChoice(isRecord(raw.summaryAi) ? raw.summaryAi : { ...raw, provider: raw.ai }),
    commitAi: aiChoice(raw.commitAi),
    commitUsesSummaryAi: raw.commitUsesSummaryAi === true,
    pullInstructions: instructions(raw.pullInstructions),
    runInstructions: instructions(raw.runInstructions),
    commitInstructions: instructions(raw.commitInstructions),
    writingInstructions: instructions(raw.writingInstructions),
    shortcuts: shortcuts(raw.shortcuts),
    forgottenDays:
      typeof raw.forgottenDays === "number" && Number.isInteger(raw.forgottenDays)
        ? Math.min(Math.max(raw.forgottenDays, 1), 365)
        : 14,
    forgottenKinds: Array.isArray(raw.forgottenKinds)
      ? FORGOTTEN_KINDS.filter((kind) => (raw.forgottenKinds as unknown[]).includes(kind))
      : [...FORGOTTEN_KINDS],
    attentionFilters: attentionFilters(raw.attentionFilters),
    // left out when unset, so the file only gains the key when someone writes it
    ...(isPort(raw.port) ? { port: raw.port } : {}),
  };
}

/** Longest name of a saved attention filter. */
const MAX_FILTER_NAME = 60;

/** Saved attention filters with a name, valid slugs and known reasons; a repeated name keeps the first. */
function attentionFilters(value: unknown): AttentionFilter[] {
  const names = new Set<string>();
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== "string") return [];
    const name = item.name.trim().slice(0, MAX_FILTER_NAME);
    if (!name || names.has(name)) return [];
    names.add(name);
    const reasons = Object.keys(INBOX_REASONS) as InboxReason[];
    const asked = Array.isArray(item.reasons) ? item.reasons : [];
    return [
      {
        name,
        repos: [...new Set(strings(item.repos).filter(isSlug))],
        reasons: reasons.filter((reason) => asked.includes(reason)),
        unseen: item.unseen === true,
      },
    ];
  });
}

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function aiChoice(value: unknown): AiChoice {
  const raw = isRecord(value) ? value : {};
  return {
    provider: oneOf(AI_PROVIDERS, raw.provider, "none"),
    claudeModel: oneOf(CLAUDE_MODELS, raw.claudeModel, "sonnet"),
    codexModel: oneOf(CODEX_MODELS, raw.codexModel, "gpt-6.2-sol"),
    copilotModel: oneOf(COPILOT_MODELS, raw.copilotModel, "claude-sonnet-5.5"),
    ollamaModel: typeof raw.ollamaModel === "string" && MODEL_PATTERN.test(raw.ollamaModel) ? raw.ollamaModel : "",
    effort: oneOf(AI_EFFORTS, raw.effort, "default"),
  };
}

function instructions(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_INSTRUCTIONS) : "";
}

/**
 * Valid combos per action, defaults for an action the input does not mention. A combo bound to two
 * actions that work on the same page stays with the first, so one key press never does two things.
 * The input's own combos come first, so the default of an action added later never takes a key the
 * user already gave to another.
 */
function shortcuts(value: unknown): Shortcuts {
  const raw = isRecord(value) ? value : {};
  const taken = new Map<string, ShortcutAction[]>();
  const result = { ...DEFAULT_SHORTCUTS };
  const actions = Object.keys(SHORTCUT_ACTIONS) as ShortcutAction[];
  const mentioned = (action: ShortcutAction) => Array.isArray(raw[action]);
  for (const action of [...actions.filter(mentioned), ...actions.filter((action) => !mentioned(action))]) {
    const combos = Array.isArray(raw[action]) ? strings(raw[action]) : DEFAULT_SHORTCUTS[action];
    result[action] = combos.filter((combo) => {
      const owners = taken.get(combo) ?? [];
      if (!COMBO_PATTERN.test(combo) || owners.some((owner) => shortcutsClash(owner, action))) return false;
      taken.set(combo, [...owners, action]);
      return true;
    });
  }
  return result;
}

function oneOf<K extends string>(choices: Record<K, string>, value: unknown, fallback: K): K {
  return typeof value === "string" && Object.hasOwn(choices, value) ? (value as K) : fallback;
}

function expandHome(dir: string): string {
  return dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir;
}

/**
 * Read config.json. Only a missing file means defaults: a file that cannot be read or parsed
 * throws, naming the file, because the next change in the UI would overwrite it.
 */
export function loadConfig(): Config {
  const file = path.join(homeDir(), "config.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return normaliseConfig({});
    throw new Error(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new Error(`${file} does not hold a JSON object`);
  return normaliseConfig(parsed);
}

/** Save the settings, keeping the file they replace as config.json.bak. */
export function saveConfig(config: Config): void {
  const file = path.join(homeDir(), "config.json");
  try {
    if (existsSync(file)) writePrivate(`${file}.bak`, readFileSync(file, "utf8"));
  } catch {
    // no backup this time; the save itself must still go through
  }
  writePrivate(file, `${JSON.stringify(config, null, 2)}\n`);
}

/** Small persistent key-value cache, used for ETag responses and the last GitHub snapshot. */
export class Cache {
  private readonly db: DatabaseSync;

  constructor(file: string = path.join(homeDir(), "cache.db")) {
    this.db = new DatabaseSync(file);
    try {
      if (file !== ":memory:") chmodSync(file, 0o600);
    } catch {
      // a file system without permissions, or a file of another user: left as it is
    }
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  get<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : null;
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }
}
