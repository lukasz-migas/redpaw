/**
 * Action history (ADR 0019): what redpaw ran on the user's repos and on GitHub, newest first.
 * One line per entry, a bulk run as one line, and an entry's commands and error only when it is
 * opened, so a long day of entries stays quick to scan. More pages load on scrolling down.
 */

import { useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  ChevronRight,
  CircleDot,
  GitBranch,
  GitPullRequest,
  type LucideIcon,
  Search,
  Smartphone,
  Sparkles,
  Workflow,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import {
  ACTION_CATEGORIES,
  ACTION_PERIODS,
  type ActionCategory,
  type ActionCommand,
  type ActionEntry,
  type ActionLink,
  type ActionPeriod,
  AI_ACTION_LABELS,
  type AiActionType,
  actionCategory,
  isActionCategory,
  isActionType,
  periodStart,
} from "../../shared/actions.ts";
import { gitFailurePrompt, type HistoryRow, historyRows, whereOf } from "../actionHistory.ts";
import { post, useActionDetail, useActionHistory, useSession } from "../api.ts";
import { issueHref, pullHref, runHref } from "../route.ts";
import { showToast } from "../toast.ts";
import { SELECT, TEXTAREA } from "./form.tsx";

export const CATEGORY_ICON: Record<ActionCategory, LucideIcon> = {
  git: GitBranch,
  pull: GitPullRequest,
  issue: CircleDot,
  ci: Workflow,
  remote: Smartphone,
  ai: Sparkles,
};

/** What the kind filter can pick: every kind, one category, or one AI feature. */
type Kind = ActionCategory | AiActionType | "";

/** How long typing in the search box waits before asking the server. */
const SEARCH_DELAY_MS = 250;

/**
 * The fixed columns of a line: open or closed, status, time, kind, summary, and from sm up repo
 * and branch. The same on every line, so the columns line up down the list.
 */
export const LINE_GRID =
  "group grid h-7 min-w-0 flex-1 grid-cols-[0.875rem_0.5rem_4rem_0.875rem_minmax(0,1fr)] items-center gap-2 rounded-md px-2 text-left hover:bg-muted/60 sm:grid-cols-[0.875rem_0.5rem_4rem_0.875rem_minmax(0,1fr)_minmax(0,14rem)]";

/** The time column: never wrapped, so a 12-hour clock stays on one line. */
export const TIME = "whitespace-nowrap text-xs text-muted-foreground tabular-nums";

/** Rows off screen are skipped by the browser until scrolled near. */
const OFFSCREEN = "[content-visibility:auto] [contain-intrinsic-size:auto_1.75rem]";

export const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const durationOf = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function hrefOf(link: ActionLink): string {
  if (link.page === "pull") return pullHref(link.slug, link.number);
  if (link.page === "issue") return issueHref(link.slug, link.number);
  return runHref(link.slug, link.number);
}

/** Shows that a line opens; on a plain entry only while it is hovered or open. */
export function Chevron({ open, always }: { open: boolean; always: boolean }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        "size-3.5 text-muted-foreground transition-transform",
        open && "rotate-90",
        !always && !open && "opacity-0 group-hover:opacity-100",
      )}
    />
  );
}

/** How a line stands: done, failed, or (in the operations panel) running or waiting to retry. */
export type DotTone = "ok" | "failed" | "waiting" | "running";

const DOT: Record<DotTone, { label: string; className: string }> = {
  ok: { label: "Done", className: "bg-ok" },
  failed: { label: "Failed", className: "bg-bad" },
  waiting: { label: "Waiting to retry", className: "bg-warn" },
  running: { label: "Running", className: "animate-pulse bg-warn" },
};

export function StatusDot({ tone, label }: { tone: DotTone; label?: string }) {
  const dot = DOT[tone];
  return (
    <span
      role="img"
      aria-label={label ?? dot.label}
      title={label ?? dot.label}
      className={cn("size-2 rounded-full", dot.className)}
    />
  );
}

/** Show the recorded Git output and offer a prompt for the failure. */
function CommandOutput({ entry, command }: { entry: ActionEntry; command: ActionCommand }) {
  const [prompt, setPrompt] = useState<string | null>(null);
  const copy = async () => {
    const text = gitFailurePrompt(entry, command);
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        showToast("success", "Copied the prompt for a coding agent");
        return;
      }
    } catch {
      // Some browsers refuse clipboard access even when the API is present.
    }
    setPrompt(text);
  };
  return (
    <details className="mt-0.5 mb-1 ml-8">
      <summary className="cursor-pointer font-sans text-muted-foreground hover:text-foreground">Output</summary>
      <pre className="mt-1 max-h-64 overflow-y-auto rounded border bg-muted/40 p-2 whitespace-pre-wrap break-words">
        {command.output}
      </pre>
      {!command.ok && (
        <Button type="button" variant="outline" size="xs" className="mt-1 font-sans" onClick={copy}>
          <Bot /> Copy AI prompt
        </Button>
      )}
      {prompt && (
        <textarea
          className={`${TEXTAREA} mt-1 w-full p-2 font-mono text-xs`}
          aria-label="Prompt for a coding agent"
          readOnly
          value={prompt}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </details>
  );
}

/** The commands an entry ran and its error, read when the entry is opened. */
export function EntryDetail({ id, indent }: { id: number; indent: boolean }) {
  const { data, error, isPending } = useActionDetail(id);
  return (
    <div className={cn("my-1 space-y-2 border-l-2 py-1 pr-2 pl-3 text-xs", indent ? "ml-16" : "ml-11")}>
      {isPending ? (
        <p className="text-muted-foreground">Loading</p>
      ) : error ? (
        <p className="text-bad">{error.message}</p>
      ) : (
        <>
          <p className="text-muted-foreground">
            {new Date(data.at).toLocaleString()}, took {durationOf(data.durationMs)}
            {data.device && `, from ${data.device}`}
            {data.batchLabel && `, part of ${data.batchLabel}`}
            {data.path && (
              <>
                {" in "}
                <span className="font-mono break-all">{data.path}</span>
              </>
            )}
          </p>
          {data.error && <pre className="whitespace-pre-wrap break-words text-bad">{data.error}</pre>}
          {data.commands.length === 0 ? (
            <p className="text-muted-foreground">No commands were run.</p>
          ) : (
            <ol className="space-y-0.5 font-mono">
              {data.commands.map((command, index) => (
                // commands repeat, so their place is part of the key
                // biome-ignore lint/suspicious/noArrayIndexKey: a recorded list never changes order
                <li key={index}>
                  <div className="flex gap-2">
                    <span className={command.running ? "text-warn" : command.ok ? "text-ok" : "text-bad"}>
                      {command.running ? "running" : command.ok ? "ok" : "failed"}
                    </span>
                    <span className="min-w-0 flex-1 break-all">{command.text}</span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {durationOf(command.durationMs)}
                    </span>
                  </div>
                  {command.output && <CommandOutput entry={data} command={command} />}
                  {command.instructions && (
                    <details className="mt-0.5 mb-1 ml-8">
                      <summary className="cursor-pointer font-sans text-muted-foreground hover:text-foreground">
                        Instructions sent ({command.instructions.length.toLocaleString()} characters)
                      </summary>
                      <pre className="mt-1 max-h-64 overflow-y-auto rounded border bg-muted/40 p-2 whitespace-pre-wrap break-words">
                        {command.instructions}
                      </pre>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}

/** One entry as a line, with its target link and device beside it. */
export function EntryLine({
  entry,
  tone,
  selected,
  open,
  indent,
  onToggle,
  onFollow,
}: {
  entry: ActionEntry;
  /** In place of done or failed, as the entry was recorded. */
  tone?: DotTone;
  selected: boolean;
  open: boolean;
  /** Inside an opened batch. */
  indent: boolean;
  onToggle: () => void;
  onFollow: () => void;
}) {
  const Icon = CATEGORY_ICON[actionCategory(entry.type)];
  const where = whereOf(entry);
  return (
    <div className={cn("flex items-center rounded-md", selected && "bg-muted", indent && "pl-5")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={LINE_GRID}
        title={new Date(entry.at).toLocaleString()}
      >
        <Chevron open={open} always={false} />
        <StatusDot tone={tone ?? entry.status} />
        <span className={TIME}>{timeOf(entry.at)}</span>
        <Icon className="size-3.5 text-muted-foreground" aria-label={ACTION_CATEGORIES[actionCategory(entry.type)]} />
        <span className="truncate">{entry.summary}</span>
        <span className="hidden truncate text-xs text-muted-foreground sm:block" title={where}>
          {where}
        </span>
      </button>
      {entry.device && (
        <span
          className="ml-1 max-w-24 shrink-0 truncate rounded border px-1 text-[11px] text-muted-foreground"
          title={`From ${entry.device}`}
        >
          {entry.device}
        </span>
      )}
      {entry.link && entry.target && (
        <a
          href={hrefOf(entry.link)}
          onClick={onFollow}
          className="ml-1 shrink-0 px-1 text-xs text-muted-foreground tabular-nums hover:text-foreground hover:underline"
        >
          {entry.target}
        </a>
      )}
    </div>
  );
}

/** A bulk run such as "Pull all" as one line: how many it covered and how many failed. */
function BatchLine({
  row,
  selected,
  open,
  onToggle,
}: {
  row: Extract<HistoryRow, { kind: "batch" }>;
  selected: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const newest = row.entries[0] as ActionEntry;
  const Icon = CATEGORY_ICON[actionCategory(newest.type)];
  const noun = row.label === "Prune" ? "branches" : "repositories";
  return (
    <div className={cn("flex items-center rounded-md", selected && "bg-muted")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={LINE_GRID}
        title={new Date(newest.at).toLocaleString()}
      >
        <Chevron open={open} always />
        <StatusDot tone={row.failed > 0 ? "failed" : "ok"} />
        <span className={TIME}>{timeOf(newest.at)}</span>
        <Icon className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
          <span className="truncate">{row.label}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {row.entries.length} {noun}
          </span>
          {row.failed > 0 && <span className="text-xs text-bad tabular-nums">{row.failed} failed</span>}
        </span>
      </button>
    </div>
  );
}

/** A line the keyboard can move to: an entry, a batch, or an entry inside an opened batch. */
interface Stop {
  key: string;
  /** Opens or closes the line. */
  toggle: () => void;
}

/** The action history dialog: filters above, and one line per entry or bulk run below. */
export function ActionHistoryDialog({
  open,
  failedOnly = 0,
  onClose,
}: {
  open: boolean;
  /**
   * Counts the openings from the toast or error of a failed action, 0 for any other. Each new one shows
   * every failure, whatever was filtered before; closing turns Failed only off again.
   */
  failedOnly?: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  // clearing is refused from paired devices, so they do not get the button
  const local = useSession()?.local === true;
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [period, setPeriod] = useState<ActionPeriod>("today");
  const [kind, setKind] = useState<Kind>("");
  const [repo, setRepo] = useState("");
  const [failed, setFailed] = useState(false);
  const [hideAi, setHideAi] = useState(false);
  const [openEntries, setOpenEntries] = useState<ReadonlySet<number>>(new Set());
  const [openBatches, setOpenBatches] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const fromToast = useRef(false);
  useEffect(() => {
    if (!open) {
      if (fromToast.current) setFailed(false);
      fromToast.current = false;
      return;
    }
    if (failedOnly === 0) return;
    fromToast.current = true;
    setText("");
    setQ("");
    setKind("");
    setRepo("");
    setHideAi(false);
    setFailed(true);
  }, [open, failedOnly]);

  useEffect(() => {
    const timer = setTimeout(() => setQ(text), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  // worked out when the preset is picked, so the list is not asked for again every render
  // biome-ignore lint/correctness/useExhaustiveDependencies: opening again starts the preset from now
  const since = useMemo(() => periodStart(period), [period, open]);
  const category = isActionCategory(kind) ? kind : "";
  const type = isActionType(kind) ? kind : "";
  // AI entries are only left out of all kinds; picking an AI kind shows them anyway
  const except = hideAi && kind === "" ? "ai" : "";
  const history = useActionHistory({ q, category, except, type, repo, failed, since }, open);
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = history;
  const entries = useMemo(() => history.data?.pages.flatMap((page) => page.entries) ?? [], [history.data]);
  const repos = history.data?.pages[0]?.repos ?? [];
  const rows = useMemo(() => historyRows(entries), [entries]);

  const toggleEntry = useCallback(
    (id: number) =>
      setOpenEntries((before) => {
        const next = new Set(before);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const toggleBatch = useCallback(
    (key: string) =>
      setOpenBatches((before) => {
        const next = new Set(before);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  /** The oldest day shown, whose count grows as more pages load. */
  const lastDay = useMemo(() => rows.findLast((row) => row.kind === "day")?.key, [rows]);

  const stops = useMemo(() => {
    const found: Stop[] = [];
    for (const row of rows) {
      if (row.kind === "entry") found.push({ key: row.key, toggle: () => toggleEntry(row.entry.id) });
      if (row.kind !== "batch") continue;
      found.push({ key: row.key, toggle: () => toggleBatch(row.key) });
      if (!openBatches.has(row.key)) continue;
      for (const entry of row.entries) {
        found.push({ key: `${row.key}:${entry.id}`, toggle: () => toggleEntry(entry.id) });
      }
    }
    return found;
  }, [rows, openBatches, toggleEntry, toggleBatch]);

  // the next page loads as the end of the list scrolls into view
  // biome-ignore lint/correctness/useExhaustiveDependencies: closing removes the end marker, and opening again makes a new one to watch
  useEffect(() => {
    const target = end.current;
    if (!target || !hasNextPage) return;
    const observer = new IntersectionObserver(
      ([seen]) => {
        if (seen?.isIntersecting && !isFetchingNextPage) void fetchNextPage();
      },
      { root: list.current, rootMargin: "400px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [open, hasNextPage, isFetchingNextPage, fetchNextPage]);

  useEffect(() => {
    if (!selected) return;
    list.current?.querySelector(`[data-stop="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const typing = target === search.current;
    const control = /^(INPUT|SELECT|BUTTON|A)$/.test(target.tagName) && !typing;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (target.tagName === "SELECT" || stops.length === 0) return;
      event.preventDefault();
      const index = stops.findIndex((stop) => stop.key === selected);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = index === -1 ? (step === 1 ? 0 : stops.length - 1) : index + step;
      setSelected(stops[Math.min(stops.length - 1, Math.max(0, next))]?.key ?? null);
    } else if (event.key === "Enter" && !control && selected) {
      event.preventDefault();
      stops.find((stop) => stop.key === selected)?.toggle();
    } else if (event.key === "/" && !typing && target.tagName !== "INPUT") {
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    }
  };

  const clear = async () => {
    setConfirmClear(false);
    try {
      await post("/api/actions/clear", {});
      setOpenEntries(new Set());
      setOpenBatches(new Set());
      await queryClient.invalidateQueries({ queryKey: ["actions"] });
    } catch (error) {
      showToast("error", `Could not clear the history: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const filtered = q.trim() !== "" || kind !== "" || except !== "" || repo !== "" || failed;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex h-[85dvh] flex-col gap-3 sm:max-w-4xl"
        onKeyDown={onKeyDown}
        onEscapeKeyDown={(event) => {
          // the dialog hears Escape before the search box can: the first one only clears the search
          if (document.activeElement === search.current && text) {
            event.preventDefault();
            setText("");
          }
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          search.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Action history</DialogTitle>
          <DialogDescription>
            What was run on your repositories, on GitHub and through your AI provider, from this computer and paired
            devices. Kept for 180 days, up to 5,000 entries.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={search}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Search actions"
              aria-label="Search actions"
              className="h-8 pl-8"
            />
          </div>
          <Segmented
            label="Time"
            value={period}
            options={(Object.entries(ACTION_PERIODS) as [ActionPeriod, string][]).map(([value, label]) => ({
              value,
              label,
            }))}
            onChange={setPeriod}
          />
          <select
            className={cn(SELECT, "w-auto")}
            aria-label="Kind of action"
            value={kind}
            onChange={(event) => setKind(event.target.value as Kind)}
          >
            <option value="">All kinds</option>
            {(Object.entries(ACTION_CATEGORIES) as [ActionCategory, string][]).map(([value, label]) =>
              value === "ai" ? (
                // AI entries can also be narrowed to one feature, such as commit messages
                <optgroup key={value} label={label}>
                  <option value={value}>All AI</option>
                  {(Object.entries(AI_ACTION_LABELS) as [AiActionType, string][]).map(([type, typeLabel]) => (
                    <option key={type} value={type}>
                      {typeLabel}
                    </option>
                  ))}
                </optgroup>
              ) : (
                <option key={value} value={value}>
                  {label}
                </option>
              ),
            )}
          </select>
          <select
            className={cn(SELECT, "w-auto max-w-48")}
            aria-label="Repository"
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
          >
            <option value="">All repositories</option>
            {repo && !repos.includes(repo) && <option value={repo}>{repo}</option>}
            {repos.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={failed} onChange={(event) => setFailed(event.target.checked)} />
            Failed only
          </label>
          {kind === "" && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={hideAi} onChange={(event) => setHideAi(event.target.checked)} />
              Hide AI
            </label>
          )}
          <div className={cn("ml-auto items-center gap-1", local ? "flex" : "hidden")}>
            {confirmClear ? (
              <>
                <Button variant="destructive" size="sm" onClick={() => void clear()}>
                  Clear everything
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmClear(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setConfirmClear(true)}>
                Clear history
              </Button>
            )}
          </div>
        </div>

        <div ref={list} className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2 text-sm">
          {history.isPending ? (
            <p className="py-6 text-center text-muted-foreground">Loading</p>
          ) : history.error ? (
            <p className="py-6 text-center text-bad">{history.error.message}</p>
          ) : rows.length === 0 ? (
            <p className="py-6 text-center text-muted-foreground">
              {filtered ? "No actions match these filters." : "Nothing recorded in this period."}
            </p>
          ) : (
            rows.map((row) => {
              if (row.kind === "day") {
                return (
                  <h3
                    key={row.key}
                    className="sticky top-0 z-[1] flex items-baseline gap-2 bg-popover px-2 pt-3 pb-1 text-xs font-medium"
                  >
                    {row.label}
                    <span className="font-normal text-muted-foreground tabular-nums">
                      {row.count.toLocaleString()}
                      {row.key === lastDay && hasNextPage ? "+" : ""}
                    </span>
                  </h3>
                );
              }
              if (row.kind === "entry") {
                const isOpen = openEntries.has(row.entry.id);
                return (
                  <div key={row.key} data-stop={row.key} className={cn(!isOpen && OFFSCREEN)}>
                    <EntryLine
                      entry={row.entry}
                      selected={selected === row.key}
                      open={isOpen}
                      indent={false}
                      onToggle={() => {
                        setSelected(row.key);
                        toggleEntry(row.entry.id);
                      }}
                      onFollow={onClose}
                    />
                    {isOpen && <EntryDetail id={row.entry.id} indent={false} />}
                  </div>
                );
              }
              const isOpen = openBatches.has(row.key);
              return (
                <div key={row.key} className={cn(!isOpen && OFFSCREEN)}>
                  <div data-stop={row.key}>
                    <BatchLine
                      row={row}
                      selected={selected === row.key}
                      open={isOpen}
                      onToggle={() => {
                        setSelected(row.key);
                        toggleBatch(row.key);
                      }}
                    />
                  </div>
                  {isOpen &&
                    row.entries.map((entry) => {
                      const key = `${row.key}:${entry.id}`;
                      const entryOpen = openEntries.has(entry.id);
                      return (
                        <div key={key} data-stop={key}>
                          <EntryLine
                            entry={entry}
                            selected={selected === key}
                            open={entryOpen}
                            indent
                            onToggle={() => {
                              setSelected(key);
                              toggleEntry(entry.id);
                            }}
                            onFollow={onClose}
                          />
                          {entryOpen && <EntryDetail id={entry.id} indent />}
                        </div>
                      );
                    })}
                </div>
              );
            })
          )}
          <div ref={end} className="h-px" />
          {isFetchingNextPage && <p className="py-2 text-center text-xs text-muted-foreground">Loading more</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
