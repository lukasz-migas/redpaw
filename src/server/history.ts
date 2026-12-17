/**
 * Action history (ADR 0019): every change redpaw makes to a repo or on GitHub, kept in its own
 * SQLite file so clearing the response cache never touches it.
 *
 * A route wraps the work of one action in `record`. While that work runs, the git runner, the
 * GitHub writes and the other command runners call `noteCommand`, which adds the command to the
 * action running in the same async context; outside an action (background polling) nothing is kept.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import {
  ACTION_PAGE_SIZE,
  type ActionBatch,
  type ActionCategory,
  type ActionCommand,
  type ActionDetail,
  type ActionEntry,
  type ActionLink,
  type ActionPage,
  type ActionType,
  type OperationsPage,
} from "../shared/actions.ts";
import { homeDir } from "./config.ts";

/** The longest argument kept in a recorded command line. */
const MAX_ARGUMENT = 200;
const DAY = 86_400_000;

interface Running {
  commands: ActionCommand[];
  /** Commands that have not finished yet, with when they started. */
  unfinished: Map<ActionCommand, number>;
  done: boolean;
}

const running = new AsyncLocalStorage<Running>();

/**
 * Note a command that is starting, for the action running now. `describe` is only called inside
 * an action. `instructions` are the full instructions of an AI call, which its command line only
 * shows cut short. Returns what to call with the outcome and optional output once it finishes.
 */
export function noteCommand(describe: () => string, instructions?: string): (ok: boolean, output?: string) => void {
  const action = running.getStore();
  if (!action || action.done) return () => undefined;
  const command: ActionCommand = { text: describe(), ok: true, durationMs: 0 };
  if (instructions) command.instructions = instructions;
  action.commands.push(command);
  action.unfinished.set(command, performance.now());
  return (ok, output) => {
    const started = action.unfinished.get(command);
    // a command that outlived its action was recorded as still running; that record stays
    if (action.done || started === undefined) return;
    action.unfinished.delete(command);
    command.ok = ok;
    command.durationMs = Math.round(performance.now() - started);
    if (output) command.output = output;
  };
}

const firstLine = (text: string): string => text.split("\n", 1)[0] ?? "";

/** The first line of a title or message, shortened to `max` characters, for a summary. */
export function headline(text: string, max = 80): string {
  const line = firstLine(text.trim());
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/**
 * A command line as it is recorded: a commit message is cut to its first line, any argument
 * longer than MAX_ARGUMENT is shortened, and an argument with spaces or quotes is quoted.
 */
export function commandText(tool: string, args: string[]): string {
  const parts = [tool];
  let isMessage = false;
  for (const arg of args) {
    let text = arg;
    if (isMessage) text = firstLine(arg);
    else if (arg.startsWith("--message=")) text = firstLine(arg);
    isMessage = !isMessage && (arg === "-m" || arg === "--message");
    if (text.length > MAX_ARGUMENT) text = `${text.slice(0, MAX_ARGUMENT)}...`;
    parts.push(text === "" || /[\s"'\\]/.test(text) ? JSON.stringify(text) : text);
  }
  return parts.join(" ");
}

/**
 * What an action records about itself. The work may change any of it once it knows more, such
 * as the number of a new pull request, and may set `error` to record a failure without throwing.
 */
export interface ActionFields {
  type: ActionType;
  summary: string;
  repo?: string | null;
  branch?: string | null;
  path?: string | null;
  target?: string | null;
  link?: ActionLink | null;
  device?: string | null;
  batch?: Batch | null;
  /** The retry queue item (ADR 0028) the action was queued as, or is a retry of. */
  retry?: string | null;
  error?: string | null;
}

/**
 * Thrown by an action's work when it finds, before it changes or sends anything, that it cannot be
 * done (a job still running, no files chosen, no activity to write about). The reads that found
 * this may have run; the action is still not recorded, as for a request refused for its input,
 * and the route answers 400. Never throw it after a write or after asking an AI provider.
 */
export class Refusal extends Error {}

/**
 * An error whose message is right for the page but more than the history should keep, such as
 * the full output of a failed AI CLI: the history keeps `recorded` instead.
 */
export class ShortenedError extends Error {
  readonly recorded: string;

  constructor(message: string, recorded: string) {
    super(message);
    this.recorded = recorded;
  }
}

/** The entries of one bulk run, such as "Pull all", share a batch. */
export interface Batch {
  id: string;
  label: string;
}

/** A new batch for a bulk run. */
export function newBatch(label: string): Batch {
  return { id: crypto.randomUUID(), label };
}

/** What the history list can be narrowed to. */
export interface ActionFilters {
  /** Text found in the summary, repo, branch, target, device, batch or error, ignoring case. */
  q?: string;
  category?: ActionCategory;
  /** Leave out the entries of this category, such as `ai`. */
  except?: ActionCategory;
  /** Only entries of this one type, such as `ai.commit-message`. */
  type?: ActionType;
  repo?: string;
  failed?: boolean;
  /** Only entries from this time on, in milliseconds since the epoch. */
  since?: number;
  /** Only entries older than the one with this id: the next page. */
  before?: number;
  limit?: number;
}

const LIST_COLUMNS =
  "id, at, type, summary, repo, branch, path, target, link, status, duration_ms, device, batch_id, batch_label, retry_id";

type Row = Record<string, SQLOutputValue>;

const text = (value: SQLOutputValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function entryOf(row: Row): ActionEntry {
  return {
    id: Number(row.id),
    at: Number(row.at),
    type: String(row.type) as ActionType,
    summary: String(row.summary),
    repo: text(row.repo),
    branch: text(row.branch),
    path: text(row.path),
    target: text(row.target),
    link: row.link == null ? null : (JSON.parse(String(row.link)) as ActionLink),
    status: row.status === "failed" ? "failed" : "ok",
    durationMs: Number(row.duration_ms),
    device: text(row.device),
    batchId: text(row.batch_id),
    batchLabel: text(row.batch_label),
    retryId: text(row.retry_id),
  };
}

/** A LIKE pattern matching `value` anywhere, with its own % and _ taken literally. */
const containing = (value: string): string => `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

/**
 * The action history in `file`, or one kept in memory until the server stops when the file cannot
 * be opened (unreadable, corrupted): a broken history never keeps redpaw from starting.
 */
export function openHistory(file?: string): ActionHistory {
  try {
    return new ActionHistory(file);
  } catch (error) {
    console.error(
      `Could not open the action history, so it is kept in memory until redpaw stops: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new ActionHistory(":memory:");
  }
}

/** The action history: a small SQLite file, newest `maxEntries` within `keepDays` kept. */
export class ActionHistory {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<(entry: ActionEntry | null) => void>();
  private readonly maxEntries: number;
  private readonly keepDays: number;

  constructor(
    file: string = path.join(homeDir(), "history.db"),
    { maxEntries = 5000, keepDays = 180 }: { maxEntries?: number; keepDays?: number } = {},
  ) {
    this.maxEntries = maxEntries;
    this.keepDays = keepDays;
    this.db = new DatabaseSync(file, { timeout: 5_000 });
    try {
      if (file !== ":memory:") chmodSync(file, 0o600);
    } catch {
      // a file system without permissions: left as it is
    }
    try {
      this.createTable();
    } catch (error) {
      this.db.close();
      throw error;
    }
    // batches left running by a redpaw that stopped never finish: what they did not record is unknown
    try {
      this.db.prepare("UPDATE batches SET ended_at = ?, interrupted = 1 WHERE ended_at IS NULL").run(Date.now());
    } catch (error) {
      console.error(`Could not close interrupted batches: ${error instanceof Error ? error.message : String(error)}`);
    }
    // also on start, so a history nothing was added to for months does not keep old entries
    try {
      this.prune();
    } catch (error) {
      console.error(`Could not prune the action history: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private createTable(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      type TEXT NOT NULL,
      summary TEXT NOT NULL,
      repo TEXT,
      branch TEXT,
      path TEXT,
      target TEXT,
      link TEXT,
      status TEXT NOT NULL,
      error TEXT,
      duration_ms INTEGER NOT NULL,
      device TEXT,
      batch_id TEXT,
      batch_label TEXT,
      commands TEXT NOT NULL
    )`);
    // added with the retry queue (ADR 0028); older files get it here
    const columns = this.db.prepare("PRAGMA table_info(actions)").all();
    if (!columns.some((column) => column.name === "retry_id"))
      this.db.exec("ALTER TABLE actions ADD COLUMN retry_id TEXT");
    // the writes waiting in the retry queue, as JSON; clearing the history leaves them
    this.db.exec("CREATE TABLE IF NOT EXISTS retries (id TEXT PRIMARY KEY, item TEXT NOT NULL)");
    // bulk runs with their number of steps, for the operations panel (issue #186)
    this.db.exec(`CREATE TABLE IF NOT EXISTS batches (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      total INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      interrupted INTEGER NOT NULL DEFAULT 0
    )`);
  }

  /** The oldest time kept, in milliseconds since the epoch. */
  private cutoff(): number {
    return Date.now() - this.keepDays * DAY;
  }

  /**
   * Drop the entries past the age limit, and the oldest beyond `maxEntries`; then the batches that
   * ended before the age limit, or before the oldest entry kept.
   */
  private prune(): void {
    this.db.prepare("DELETE FROM actions WHERE at < ?").run(this.cutoff());
    this.db
      .prepare("DELETE FROM actions WHERE id <= (SELECT id FROM actions ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .run(this.maxEntries);
    this.db
      .prepare(
        "DELETE FROM batches WHERE ended_at IS NOT NULL AND (ended_at < ? OR ended_at < (SELECT MIN(at) FROM actions))",
      )
      .run(this.cutoff());
  }

  /**
   * A bulk run starts with `total` steps, each recorded on its own with `batch`; its label and
   * number of steps are kept so a page opened later can show its progress. Call `endBatch` in a
   * `finally`. A history that cannot be written never fails the run.
   */
  startBatch(batch: Batch, total: number): void {
    this.writeBatch(() =>
      this.db
        .prepare("INSERT OR REPLACE INTO batches (id, label, total, started_at) VALUES (?, ?, ?, ?)")
        .run(batch.id, batch.label, total, Date.now()),
    );
  }

  /**
   * A bulk run started with `startBatch` has ended. It also clears `interrupted`, which another
   * redpaw starting on the same folder (and failing to take the port) sets on runs still going here.
   */
  endBatch(batch: Batch): void {
    this.writeBatch(() =>
      this.db.prepare("UPDATE batches SET ended_at = ?, interrupted = 0 WHERE id = ?").run(Date.now(), batch.id),
    );
  }

  /** Change the batches table and tell the subscribers; a failure is only logged. */
  private writeBatch(write: () => void): void {
    try {
      write();
    } catch (error) {
      console.error(`Could not record a batch: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const listener of this.listeners) listener(null);
  }

  /**
   * Bulk runs still running or started or ended since `since`, and entries since then with every
   * entry of those runs; AI calls are left out, as they change nothing.
   */
  operations(since: number): OperationsPage {
    const from = Math.max(since, this.cutoff());
    const batches = this.db
      .prepare(
        "SELECT * FROM batches WHERE ended_at IS NULL OR started_at >= ? OR ended_at >= ? ORDER BY started_at DESC",
      )
      .all(from, from)
      .map(
        (row): ActionBatch => ({
          id: String(row.id),
          label: String(row.label),
          total: Number(row.total),
          startedAt: Number(row.started_at),
          endedAt: row.ended_at == null ? null : Number(row.ended_at),
          interrupted: Number(row.interrupted) === 1,
        }),
      );
    const recent = this.db
      .prepare(`SELECT ${LIST_COLUMNS} FROM actions WHERE at >= ? AND type NOT LIKE 'ai.%' ORDER BY id DESC LIMIT ?`)
      .all(from, ACTION_PAGE_SIZE + 1);
    const ids = batches.map((batch) => batch.id);
    const members =
      ids.length === 0
        ? []
        : this.db
            .prepare(
              `SELECT ${LIST_COLUMNS} FROM actions WHERE at >= ? AND batch_id IN (${ids.map(() => "?").join(", ")})`,
            )
            .all(this.cutoff(), ...ids);
    const entries = new Map<number, ActionEntry>();
    for (const row of [...recent.slice(0, ACTION_PAGE_SIZE), ...members]) entries.set(Number(row.id), entryOf(row));
    return {
      batches,
      entries: [...entries.values()].sort((a, b) => b.id - a.id),
      more: recent.length > ACTION_PAGE_SIZE,
    };
  }

  /**
   * Run the work of one action and record it when it ends: as failed when it throws (the error
   * is thrown on) or sets `error`, otherwise as done. A `Refusal` is thrown on without recording
   * anything. A history that cannot be written is reported on the console and never fails the action.
   */
  async record<T>(start: ActionFields, work: (fields: ActionFields) => Promise<T>): Promise<T> {
    const fields: ActionFields = { ...start };
    const action: Running = { commands: [], unfinished: new Map(), done: false };
    const began = performance.now();
    const finish = (error: string | null) => {
      action.done = true;
      const now = performance.now();
      for (const [command, started] of action.unfinished) {
        command.running = true;
        command.ok = false;
        command.durationMs = Math.round(now - started);
      }
      try {
        this.add({
          at: Date.now(),
          type: fields.type,
          summary: fields.summary,
          repo: fields.repo ?? null,
          branch: fields.branch ?? null,
          path: fields.path ?? null,
          target: fields.target ?? null,
          link: fields.link ?? null,
          status: error === null ? "ok" : "failed",
          durationMs: Math.round(performance.now() - began),
          device: fields.device ?? null,
          batchId: fields.batch?.id ?? null,
          batchLabel: fields.batch?.label ?? null,
          retryId: fields.retry ?? null,
          error,
          commands: action.commands,
        });
      } catch (problem) {
        console.error(`Could not record an action: ${problem instanceof Error ? problem.message : String(problem)}`);
      }
    };
    let result: T;
    try {
      result = await running.run(action, () => work(fields));
    } catch (error) {
      if (error instanceof Refusal) action.done = true;
      else if (error instanceof ShortenedError) finish(error.recorded);
      else finish(error instanceof Error ? error.message : String(error));
      throw error;
    }
    finish(fields.error ?? null);
    return result;
  }

  /** Store an entry, drop what is past the limits, and tell the subscribers. */
  add(entry: Omit<ActionDetail, "id">): ActionEntry {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO actions (at, type, summary, repo, branch, path, target, link, status, error, duration_ms, device, batch_id, batch_label, retry_id, commands)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.at,
        entry.type,
        entry.summary,
        entry.repo,
        entry.branch,
        entry.path,
        entry.target,
        entry.link ? JSON.stringify(entry.link) : null,
        entry.status,
        entry.error,
        entry.durationMs,
        entry.device,
        entry.batchId,
        entry.batchLabel,
        entry.retryId,
        JSON.stringify(entry.commands),
      );
    this.prune();
    const { error: _error, commands: _commands, ...listed } = entry;
    const stored: ActionEntry = { id: Number(lastInsertRowid), ...listed };
    for (const listener of this.listeners) listener(stored);
    return stored;
  }

  /** A page of entries matching `filters`, newest first. */
  list(filters: ActionFilters): ActionPage {
    // entries past the age limit are never listed, even before the next prune removes them
    const where: string[] = ["at >= ?"];
    const values: SQLInputValue[] = [this.cutoff()];
    if (filters.q?.trim()) {
      const columns = ["summary", "repo", "branch", "target", "device", "batch_label", "error", "retry_id"];
      where.push(`(${columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
      values.push(...columns.map(() => containing(filters.q?.trim() ?? "")));
    }
    if (filters.category) {
      where.push("type LIKE ?");
      values.push(`${filters.category}.%`);
    }
    if (filters.except) {
      where.push("type NOT LIKE ?");
      values.push(`${filters.except}.%`);
    }
    if (filters.type) {
      where.push("type = ?");
      values.push(filters.type);
    }
    if (filters.repo) {
      where.push("repo = ?");
      values.push(filters.repo);
    }
    if (filters.failed) where.push("status = 'failed'");
    if (filters.since !== undefined) {
      where.push("at >= ?");
      values.push(filters.since);
    }
    if (filters.before !== undefined) {
      where.push("id < ?");
      values.push(filters.before);
    }
    const limit = filters.limit ?? ACTION_PAGE_SIZE;
    const rows = this.db
      .prepare(`SELECT ${LIST_COLUMNS} FROM actions WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
      .all(...values, limit + 1);
    const repos = this.db
      .prepare("SELECT DISTINCT repo FROM actions WHERE repo IS NOT NULL AND at >= ? ORDER BY repo")
      .all(this.cutoff())
      .map((row) => String(row.repo));
    return { entries: rows.slice(0, limit).map(entryOf), more: rows.length > limit, repos };
  }

  /** One entry with its error and commands, or null when there is none with that id. */
  detail(id: number): ActionDetail | null {
    const row = this.db.prepare(`SELECT ${LIST_COLUMNS}, error, commands FROM actions WHERE id = ?`).get(id);
    if (!row) return null;
    return {
      ...entryOf(row),
      error: text(row.error),
      commands: JSON.parse(String(row.commands)) as ActionCommand[],
    };
  }

  /** Forget every entry, and the batches that ended; a batch still running keeps recording. */
  clear(): void {
    this.db.exec("DELETE FROM actions");
    this.db.exec("DELETE FROM batches WHERE ended_at IS NOT NULL");
    for (const listener of this.listeners) listener(null);
  }

  /**
   * Call `listener` with each entry as it is recorded, and with null when all are cleared or a
   * batch starts or ends. Returns how to stop.
   */
  subscribe(listener: (entry: ActionEntry | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The writes the retry queue (ADR 0028) kept, in the order they were saved. */
  loadRetries(): unknown[] {
    return this.db
      .prepare("SELECT item FROM retries ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.item)) as unknown);
  }

  /** Keep `items` as the writes waiting in the retry queue, in place of those kept before. */
  saveRetries(items: { id: string }[]): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM retries");
      const insert = this.db.prepare("INSERT INTO retries (id, item) VALUES (?, ?)");
      for (const item of items) insert.run(item.id, JSON.stringify(item));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Close the database file; for tests, and for a server that stops. */
  close(): void {
    this.db.close();
  }
}
