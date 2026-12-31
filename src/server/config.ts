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
import { isOwnerEntry, MAX_GROUP_NAME } from "../shared/groups.ts";
import {
  AGENTS,
  AI_EFFORTS,
  AI_PROVIDERS,
  type AiChoice,
  APP_NAME,
  type AttentionFilter,
  type CacheKindStats,
  type CacheStats,
  CLAUDE_MODELS,
  CODEX_MODELS,
  COPILOT_MODELS,
  type Config,
  DEFAULT_FAR_BEHIND,
  DEFAULT_SHORTCUTS,
  DEFAULT_STALE_DAYS,
  EDITORS,
  FORGOTTEN_KINDS,
  HEALTH_CHECKS,
  INBOX_REASONS,
  type InboxReason,
  MAX_INSTRUCTIONS,
  type RepoGroup,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type Shortcuts,
  shortcutsClash,
  TERMINALS,
  type TerminalId,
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

/** Terminals the server's platform can launch from the Open in settings. */
export function terminalChoices(): Partial<Record<TerminalId, string>> {
  const { terminal, ghostty, warp } = TERMINALS;
  if (process.platform === "darwin") return TERMINALS;
  if (process.platform === "linux") return { terminal, ghostty, warp };
  if (process.platform === "win32") return { terminal, warp };
  return { terminal };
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
    terminal: oneOf(terminalChoices(), raw.terminal, "terminal"),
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
    groups: groups(raw.groups),
    ...(isRecord(raw.releaseAssets)
      ? {
          releaseAssets: Object.fromEntries(
            Object.entries(raw.releaseAssets).flatMap(([slug, value]) => {
              if (!isSlug(slug)) return [];
              const names = [
                ...new Set(
                  strings(value)
                    .map((name) => name.trim())
                    .filter(Boolean),
                ),
              ];
              return names.length ? [[slug.toLowerCase(), names]] : [];
            }),
          ),
        }
      : {}),
    healthChecks: Array.isArray(raw.healthChecks)
      ? HEALTH_CHECKS.filter((check) => (raw.healthChecks as unknown[]).includes(check))
      : [...HEALTH_CHECKS],
    healthStaleMonths:
      typeof raw.healthStaleMonths === "number" && Number.isInteger(raw.healthStaleMonths)
        ? Math.min(Math.max(raw.healthStaleMonths, 1), 120)
        : 6,
    healthPythonFloor: floor(raw.healthPythonFloor),
    healthNodeFloor: floor(raw.healthNodeFloor),
    deleteBranchAfterMerge: raw.deleteBranchAfterMerge === true,
    worktreeFarBehind: wholeIn(raw.worktreeFarBehind, 1, 10_000, DEFAULT_FAR_BEHIND),
    worktreeStaleDays: wholeIn(raw.worktreeStaleDays, 1, 365, DEFAULT_STALE_DAYS),
    mergeWhenGreen: raw.mergeWhenGreen === true,
    rerunFailedOnAutoMerge: raw.rerunFailedOnAutoMerge === true,
    pullDefaultAfterMerge: raw.pullDefaultAfterMerge !== false,
    pruneAfterMerge: raw.pruneAfterMerge === true,
    agentHandoff: raw.agentHandoff === true,
    agent: oneOf(AGENTS, raw.agent, "claude"),
    agentRunInstructions: instructions(raw.agentRunInstructions),
    agentIssueInstructions: instructions(raw.agentIssueInstructions),
    autoFetch: raw.autoFetch !== false,
    autoFetchMinutes: wholeIn(raw.autoFetchMinutes, 1, 60, 5),
    // left out when unset, so the file only gains the key when someone writes it
    ...(isPort(raw.port) ? { port: raw.port } : {}),
  };
}

/** A whole number kept between `min` and `max`, or `fallback` when it is not one. */
function wholeIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback;
}

/** A version floor typed in settings, such as ">=3.10": trimmed, short, empty when not a string. */
function floor(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 40) : "";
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

/**
 * Repo groups with a name and valid entries: lower-cased slugs and "owner/*", or absolute paths of
 * clones without GitHub. A name repeated in any case keeps the first group.
 */
function groups(value: unknown): RepoGroup[] {
  const names = new Set<string>();
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== "string") return [];
    const name = item.name.trim().slice(0, MAX_GROUP_NAME);
    if (!name || names.has(name.toLowerCase())) return [];
    names.add(name.toLowerCase());
    const repos = strings(item.repos).flatMap((entry) => {
      if (isOwnerEntry(entry) || isSlug(entry)) return [entry.toLowerCase()];
      return path.isAbsolute(entry) ? [path.resolve(entry)] : [];
    });
    return [{ name, repos: [...new Set(repos)] }];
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

function oneOf<K extends string>(choices: Partial<Record<K, string>>, value: unknown, fallback: K): K {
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

const DAY = 86_400_000;
const MB = 1024 * 1024;
/** Writes prune the cache at most this often; opening it prunes too. */
const PRUNE_EVERY = 3_600_000;
/** Size the write-ahead log of cache.db is cut back to when SQLite starts it over. */
const WAL_KEEP_BYTES = 4 * MB;

/** How long one kind of cache entry is kept; null means no limit. */
interface CacheKind {
  /** Start of the keys of this kind. The first kind that matches a key is its kind. */
  prefix: string;
  label: string;
  /** An entry written longer ago than this is dropped. */
  keepDays: number | null;
  /** Past this many bytes of values, the oldest entries of the kind are dropped. */
  maxBytes: number | null;
}

const CACHE_KINDS: CacheKind[] = [
  // log, steps and tests of a finished job: the largest rows, and an old run is rarely opened again.
  // "job" also takes the "job:" and "job2:" rows earlier versions wrote and no longer read.
  { prefix: "job", label: "CI job reports", keepDays: 14, maxBytes: 100 * MB },
  { prefix: "junit:", label: "CI test reports", keepDays: 14, maxBytes: 50 * MB },
  // only worth keeping while the same request is made again; losing one costs one full request
  { prefix: "etag:", label: "GitHub responses", keepDays: 7, maxBytes: 50 * MB },
  // small, and slow or costly to make again
  { prefix: "summary:", label: "AI summaries", keepDays: 90, maxBytes: 20 * MB },
  // one row, rewritten when the GitHub overview changes (and at least every few minutes while polling),
  // that shows the board at once on start
  { prefix: "snapshot", label: "Board snapshot", keepDays: null, maxBytes: null },
  // the last local scan and when each clone was read, shown on start until the first scan is done
  { prefix: "local", label: "Local repos", keepDays: null, maxBytes: null },
  // one small row; losing it would quietly stop merges someone asked for
  { prefix: "greenMerges", label: "Merges waiting for checks", keepDays: null, maxBytes: null },
  // one row; losing it would bring back every item put away from Needs attention
  { prefix: "queueMarks", label: "Done and snoozed items", keepDays: null, maxBytes: null },
  { prefix: "", label: "Other", keepDays: 30, maxBytes: 10 * MB },
];

function kindOf(key: string): CacheKind {
  return CACHE_KINDS.find((kind) => key.startsWith(kind.prefix)) as CacheKind;
}

/**
 * Small persistent key-value cache: ETag responses, the last GitHub snapshot, finished job and
 * test reports, and AI summaries. Entries are dropped by age and size per kind (CACHE_KINDS) when
 * the cache is opened and at most hourly on a write.
 */
export class Cache {
  private readonly db: DatabaseSync;
  private prunedAt = 0;

  constructor(file: string = path.join(homeDir(), "cache.db")) {
    // another program reading the file (a backup, a database browser) is waited for, not an error
    this.db = new DatabaseSync(file, { timeout: 5_000 });
    try {
      if (file !== ":memory:") chmodSync(file, 0o600);
    } catch {
      // a file system without permissions, or a file of another user: left as it is
    }
    // a write-ahead log appends a write instead of rewriting a rollback journal. Every commit is still
    // synced (the default FULL), so a merge someone asked for survives a crash of the machine. The log
    // only grows by itself, so it is cut back to WAL_KEEP_BYTES whenever SQLite starts it over
    this.tidy("switch the journal of", () => {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec(`PRAGMA journal_size_limit = ${WAL_KEEP_BYTES}`);
    });
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, written_at INTEGER NOT NULL DEFAULT 0)",
    );
    const columns = this.db.prepare("PRAGMA table_info(kv)").all();
    if (!columns.some((column) => column.name === "written_at")) {
      // a file from before entries were dated: its rows count as written now, so none goes at once
      this.db.exec("ALTER TABLE kv ADD COLUMN written_at INTEGER NOT NULL DEFAULT 0");
      this.db.prepare("UPDATE kv SET written_at = ?").run(Date.now());
    }
    // tidying up must never keep the server from starting; the next start tries again
    this.tidy("prune", () => this.prune());
    this.tidy("compact", () => {
      if (this.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2) return;
      // incremental, so a prune can give space back to the file system; a file made before this
      // only switches when it is rebuilt (which needs free disk space as large as the file), and
      // that also drops the space pruned just now
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM");
      this.emptyLog();
    });
  }

  /**
   * Copy the write-ahead log into the database and truncate it, after a large delete or rebuild, so
   * the space goes back to the file system and the removed rows do not stay on disk in the log.
   */
  private emptyLog(): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Run a clean-up step, logging a failure instead of throwing it. */
  private tidy(what: string, step: () => void): void {
    try {
      step();
    } catch (error) {
      console.error(`Could not ${what} the cache: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  get<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : null;
  }

  set(key: string, value: unknown): void {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO kv (key, value, written_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, written_at = excluded.written_at",
      )
      .run(key, JSON.stringify(value), now);
    // also when the clock went back past the last prune
    if (now - this.prunedAt >= PRUNE_EVERY || now < this.prunedAt) this.tidy("prune", () => this.prune(now));
  }

  /**
   * Mark an entry as still in use, as when GitHub answers that a response has not changed, so it
   * is not pruned as old. Writes at most once a day per entry, so steady polling does not write.
   */
  touch(key: string): void {
    const now = Date.now();
    this.db.prepare("UPDATE kv SET written_at = ? WHERE key = ? AND written_at < ?").run(now, key, now - DAY);
  }

  /**
   * Drop the entries past the age or size limit of their kind, newest kept first, and give the
   * space back to the file system.
   */
  prune(now: number = Date.now()): void {
    this.prunedAt = Date.now(); // not `now`: a later one would hold off pruning on a write until then
    const rows = this.db
      .prepare("SELECT key, written_at, octet_length(value) AS bytes FROM kv ORDER BY written_at DESC, key")
      .all();
    const totals = new Map<CacheKind, number>();
    const expired: string[] = [];
    for (const row of rows) {
      const key = String(row.key);
      const kind = kindOf(key);
      const total = (totals.get(kind) ?? 0) + Number(row.bytes);
      totals.set(kind, total);
      const old = kind.keepDays !== null && now - Number(row.written_at) > kind.keepDays * DAY;
      if (old || (kind.maxBytes !== null && total > kind.maxBytes)) expired.push(key);
    }
    if (expired.length === 0) return;
    const remove = this.db.prepare("DELETE FROM kv WHERE key = ?");
    this.db.exec("BEGIN");
    try {
      for (const key of expired) remove.run(key);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.db.exec("PRAGMA incremental_vacuum");
    this.emptyLog();
  }

  /** Remove every entry. Settings and paired devices are files of their own and stay as they are. */
  clear(): void {
    this.db.exec("DELETE FROM kv");
    this.db.exec("PRAGMA incremental_vacuum");
    this.emptyLog();
  }

  /** Size of the database file and of each kind of entry in it. */
  stats(): CacheStats {
    const kinds = new Map(
      CACHE_KINDS.map((kind) => [kind, { label: kind.label, entries: 0, bytes: 0, keepDays: kind.keepDays }]),
    );
    for (const row of this.db.prepare("SELECT key, octet_length(value) AS bytes FROM kv").all()) {
      const stats = kinds.get(kindOf(String(row.key))) as CacheKindStats;
      stats.entries++;
      stats.bytes += Number(row.bytes);
    }
    const pages = Number(this.db.prepare("PRAGMA page_count").get()?.page_count);
    const pageSize = Number(this.db.prepare("PRAGMA page_size").get()?.page_size);
    return { bytes: pages * pageSize, kinds: [...kinds.values()] };
  }
}
