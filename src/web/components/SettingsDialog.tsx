/**
 * Settings, in eight categories: which apps open repos and forgotten work, where repos come from and
 * which of them the board shows, repo groups, repo health checks, keyboard shortcuts, AI summaries,
 * the look of the page, and maintenance (whether git and gh are set up, GitHub rate limits and the
 * response cache).
 */

import {
  FolderGit2,
  HeartPulse,
  Keyboard,
  Layers,
  type LucideIcon,
  Palette,
  Plus,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { commitChoice, effectiveEffort, effortsFor } from "../../shared/ai.ts";
import { type RepoRow, slugFromInput } from "../../shared/board.ts";
import {
  AGENTS,
  type AgentId,
  AI_EFFORTS,
  AI_PROVIDERS,
  type AiChoice,
  type AiEffort,
  type AiProviderId,
  type AiStatus,
  APP_NAME,
  CLAUDE_MODELS,
  type ClaudeModelId,
  CODEX_MODELS,
  COPILOT_MODELS,
  type CodexModelId,
  type Config,
  type CopilotModelId,
  DEFAULT_SHORTCUTS,
  EDITORS,
  type EditorId,
  FORGOTTEN_KINDS,
  type ForgottenKind,
  MAX_INSTRUCTIONS,
  type RootStatus,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  type ShortcutScope,
  shortcutScope,
  shortcutsClash,
  TERMINALS,
  type TerminalId,
} from "../../shared/types.ts";
import { useAiStatus, useCacheStats, useClearCache, useGitHubUsage, useSession, useSetupRoots } from "../api.ts";
import { comboOf, formatCombo } from "../shortcuts.ts";
import {
  DIFF_CHANGES,
  DIFF_LAYOUT,
  DIFF_SYNTAX,
  DIFF_WHITESPACE,
  DIFF_WORDS,
  DIFF_WRAP,
  FILE_LIST_WIDTH,
  FONT_SIZE,
  isNamedTheme,
  PAGE_WIDTH,
  PALETTE,
  type Setting,
  setSetting,
  setTheme,
  THEMES,
  type ThemeChoice,
  useSetting,
  useTheme,
} from "../theme.ts";
import { ErrorText, Field, SELECT, TEXTAREA } from "./form.tsx";
import { GroupSettings } from "./GroupSettings.tsx";
import { HealthSettings } from "./HealthSettings.tsx";
import { formatBytes } from "./ImageDiff.tsx";
import { rootNote, ToolChecks } from "./SetupPanel.tsx";

type ListKey = "roots" | "repos" | "remoteOnly" | "excluded";

/** In the order the settings list them. */
const CATEGORIES = {
  general: { label: "General", icon: Settings2 },
  repositories: { label: "Repositories", icon: FolderGit2 },
  groups: { label: "Groups", icon: Layers },
  health: { label: "Health", icon: HeartPulse },
  shortcuts: { label: "Shortcuts", icon: Keyboard },
  ai: { label: "AI", icon: Sparkles },
  appearance: { label: "Appearance", icon: Palette },
  maintenance: { label: "Maintenance", icon: Wrench },
} as const satisfies Record<string, { label: string; icon: LucideIcon }>;
export type Category = keyof typeof CATEGORIES;

/** Props every category gets. */
interface CategoryProps {
  config: Config;
  onSave: (config: Config) => void;
}

function Group({ title, help, children }: { title: string; help?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
      {children}
    </section>
  );
}

function EditableList({
  title,
  help,
  placeholder,
  items,
  parse,
  invalid,
  removeLabel = "Remove",
  onAdd,
  onRemove,
  note,
}: {
  title: string;
  help: string;
  placeholder?: string;
  items: string[];
  /** What the button next to an item does, for its tooltip and accessible name. */
  removeLabel?: string;
  /** Turn what was typed into the value to add, or null when it is not valid. */
  parse?: (value: string) => string | null;
  /** Shown when `parse` refuses the input. */
  invalid?: string;
  onAdd?: (value: string) => void;
  onRemove: (value: string) => void;
  /** A short note shown next to an item, such as what scanning it found. */
  note?: (item: string) => ReactNode;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value) return;
    const parsed = parse ? parse(value) : value;
    if (parsed === null) {
      setError(invalid ?? "This value is not valid");
      return;
    }
    onAdd?.(parsed);
    setDraft("");
  };
  return (
    <Group title={title} help={help}>
      {items.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {items.map((item) => (
            <li key={item} className="flex items-center gap-2 py-1 pl-3 pr-1">
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={item}>
                {item}
              </span>
              {note?.(item)}
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`${removeLabel} ${item}`}
                title={removeLabel}
                onClick={() => onRemove(item)}
              >
                {removeLabel === "Remove" ? <X /> : <RotateCcw />}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {onAdd && (
        <form onSubmit={submit} className="flex gap-2">
          <Input
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            aria-invalid={error !== null}
            placeholder={placeholder}
            aria-label={title}
            className="font-mono text-xs"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button type="submit" variant="outline" disabled={!draft.trim()}>
            <Plus /> Add
          </Button>
        </form>
      )}
      <ErrorText error={error} />
    </Group>
  );
}

/** A select over a fixed set of choices. */
function Choice<K extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: K;
  choices: Partial<Record<K, string>>;
  onChange: (value: K) => void;
}) {
  return (
    <Field label={label}>
      <select className={SELECT} value={value} onChange={(event) => onChange(event.target.value as K)}>
        {(Object.entries(choices) as [K, string][]).map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </Field>
  );
}

const FORGOTTEN_DAYS: Record<string, string> = {
  "3": "3 days",
  "7": "a week",
  "14": "2 weeks",
  "30": "a month",
  "90": "3 months",
};

const FAR_BEHIND: Record<string, string> = {
  "10": "10 commits",
  "25": "25 commits",
  "50": "50 commits",
  "100": "100 commits",
  "250": "250 commits",
};

const FETCH_MINUTES: Record<string, string> = {
  "2": "2 minutes",
  "5": "5 minutes",
  "10": "10 minutes",
  "15": "15 minutes",
  "30": "30 minutes",
  "60": "an hour",
};

const STALE_DAYS: Record<string, string> = {
  "7": "a week",
  "14": "2 weeks",
  "30": "a month",
  "60": "2 months",
  "90": "3 months",
};

const FORGOTTEN_LABEL: Record<ForgottenKind, string> = {
  unpushed: "Unpushed branches",
  stashes: "Stashes",
  stale: "Untouched changes",
  merged: "Merged branches",
};

/** What scanning a folder found: its repo count, or in red why it shows none. */
function RootNote({ path, roots }: { path: string; roots: RootStatus[] | undefined }): ReactElement | null {
  const status = roots?.find((root) => root.path === path);
  if (!status) return null; // not read yet, or added and not saved yet
  const note = rootNote(status);
  return (
    <span
      className={cn(
        "max-w-[50%] shrink-0 truncate text-xs",
        note.tone === "bad" ? "text-bad" : "text-muted-foreground",
      )}
      title={note.text}
    >
      {note.text}
    </span>
  );
}

function RepositorySettings({ config, onSave, rows }: CategoryProps & { rows: RepoRow[] }) {
  const add = (key: ListKey) => (value: string) => onSave({ ...config, [key]: [...new Set([...config[key], value])] });
  const remove = (key: ListKey) => (value: string) =>
    onSave({ ...config, [key]: config[key].filter((item) => item !== value) });
  const { data: roots } = useSetupRoots(config.roots.length > 0);
  return (
    <>
      <EditableList
        title="Folders to scan"
        help="Every git repository directly inside these folders is added. Paths are on the machine that runs the server; ~ is your home folder."
        placeholder="~/Documents/GitHub"
        items={config.roots}
        onAdd={add("roots")}
        onRemove={remove("roots")}
        note={(path) => <RootNote path={path} roots={roots} />}
      />
      <EditableList
        title="Individual repositories"
        help="Paths of clones that live somewhere else."
        placeholder="~/work/some-repo"
        items={config.repos}
        onAdd={add("repos")}
        onRemove={remove("repos")}
      />
      <EditableList
        title="GitHub only"
        help="Repositories to track without a local clone, as owner/name or a GitHub address."
        placeholder="owner/name"
        items={config.remoteOnly}
        parse={slugFromInput}
        invalid="Enter owner/name, or paste the repository's GitHub address."
        onAdd={add("remoteOnly")}
        onRemove={remove("remoteOnly")}
      />
      <BoardRepos config={config} onSave={onSave} rows={rows} />
      {config.excluded.length > 0 && (
        <EditableList
          title="Removed from the board"
          help="Clones left off the board; their folders are untouched. Bring one back to show it again."
          items={config.excluded}
          removeLabel="Bring back"
          onRemove={remove("excluded")}
        />
      )}
    </>
  );
}

function GeneralSettings({ config, onSave }: CategoryProps) {
  const terminals = useSession()?.terminals ?? { terminal: TERMINALS.terminal };
  return (
    <>
      <Group
        title="Open in"
        help="Apps the editor and terminal buttons of a worktree start, on the machine that runs the server."
      >
        <div className="grid grid-cols-2 gap-2">
          <Choice<EditorId>
            label="Editor"
            value={config.editor}
            choices={EDITORS}
            onChange={(editor) => onSave({ ...config, editor })}
          />
          <Choice<TerminalId>
            label="Terminal"
            value={Object.hasOwn(terminals, config.terminal) ? config.terminal : "terminal"}
            choices={terminals}
            onChange={(terminal) => onSave({ ...config, terminal })}
          />
        </div>
      </Group>
      <Group
        title="Worktrees"
        help="Marks on the worktrees of a repo page: a branch far behind the default branch, and a linked worktree nobody has committed to in a while."
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Choice<string>
            label="Warn when behind the default branch by"
            value={String(config.worktreeFarBehind)}
            // a number set in the config file by hand is offered too
            choices={{
              ...FAR_BEHIND,
              [String(config.worktreeFarBehind)]: `${config.worktreeFarBehind} commits`,
              ...FAR_BEHIND,
            }}
            onChange={(commits) => onSave({ ...config, worktreeFarBehind: Number(commits) })}
          />
          <Choice<string>
            label="Mark a worktree stale after no commit for"
            value={String(config.worktreeStaleDays)}
            choices={{
              ...STALE_DAYS,
              [String(config.worktreeStaleDays)]: `${config.worktreeStaleDays} days`,
              ...STALE_DAYS,
            }}
            onChange={(days) => onSave({ ...config, worktreeStaleDays: Number(days) })}
          />
        </div>
      </Group>
      <Group
        title="Background fetch"
        help="While a redpaw page is open, each clone is fetched in the background, so commits pushed from another device show as behind, ready to pull, and raise an alert. A repo whose default branch moves on GitHub is fetched within a few minutes, sooner than the interval. Hidden repos are left out, and a fetch that fails is tried again after half an hour."
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.autoFetch}
            onChange={(event) => onSave({ ...config, autoFetch: event.target.checked })}
          />
          Fetch clones in the background
        </label>
        {config.autoFetch && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Choice<string>
              label="Fetch each clone every"
              value={String(config.autoFetchMinutes)}
              // a number set in the config file by hand is offered too
              choices={{
                ...FETCH_MINUTES,
                [String(config.autoFetchMinutes)]: `${config.autoFetchMinutes} minutes`,
                ...FETCH_MINUTES,
              }}
              onChange={(minutes) => onSave({ ...config, autoFetchMinutes: Number(minutes) })}
            />
          </div>
        )}
      </Group>
      <Group
        title="Pull requests"
        help="A merge from redpaw, one at a time or a batch of dependency updates, can delete the merged branch on GitHub. The merge dialog has a checkbox for each merge; this sets where it starts. A branch in a fork, with commits that were not merged, or that other open pull requests use is kept. Auto-merge and merge when green happen later, so only the repo's own setting deletes their branch. After a merge made here, the branch it merged into (usually the default) is also pulled in the repo's local clones, unless it has uncommitted changes, in which case it is only fetched. This runs in the background and shows in the action history. The second option removes the merged branch from local clones, with its worktree, only while the branch is still at the merged commit and the worktree has no changes."
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.deleteBranchAfterMerge}
            onChange={(event) => onSave({ ...config, deleteBranchAfterMerge: event.target.checked })}
          />
          Delete the branch after merging
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.pullDefaultAfterMerge}
            onChange={(event) => onSave({ ...config, pullDefaultAfterMerge: event.target.checked })}
          />
          Pull the base branch after merging
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.pruneAfterMerge}
            onChange={(event) => onSave({ ...config, pruneAfterMerge: event.target.checked })}
          />
          Remove the merged local branch and its worktree
        </label>
      </Group>
      <Group
        title="Merge when green"
        help="An Auto-merge button on open pull requests, in the pull request lists and on a pull request's page. It merges once every check passes, at the commit you saw: GitHub's own auto-merge where branch protection waits for checks, otherwise redpaw merges it, but only while a redpaw page is open. A new push stops it."
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.mergeWhenGreen}
            onChange={(event) => onSave({ ...config, mergeWhenGreen: event.target.checked })}
          />
          Offer to merge pull requests when their checks pass
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.rerunFailedOnAutoMerge}
            onChange={(event) => onSave({ ...config, rerunFailedOnAutoMerge: event.target.checked })}
          />
          Select rerunning failed workflows by default when enabling auto-merge
        </label>
        <p className="text-xs text-muted-foreground">
          The rerun option is selected when the pull request shows failing checks. Rerunning requires a failed GitHub
          Actions workflow for the commit. You can change the choice in each confirmation dialog.
        </p>
      </Group>
      <Group
        title="Forgotten work"
        help="Listed on the Needs attention tab, across every clone. Merged branches are only listed; deleting them stays in the terminal."
      >
        <Choice<string>
          label="Uncommitted changes count as forgotten after"
          value={String(config.forgottenDays)}
          // a number set in the config file by hand is offered too
          choices={{
            ...FORGOTTEN_DAYS,
            [String(config.forgottenDays)]: `${config.forgottenDays} days`,
            ...FORGOTTEN_DAYS,
          }}
          onChange={(days) => onSave({ ...config, forgottenDays: Number(days) })}
        />
        <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
          {FORGOTTEN_KINDS.map((kind) => (
            <label key={kind} className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={config.forgottenKinds.includes(kind)}
                onChange={(event) =>
                  onSave({
                    ...config,
                    forgottenKinds: event.target.checked
                      ? [...config.forgottenKinds, kind]
                      : config.forgottenKinds.filter((other) => other !== kind),
                  })
                }
              />
              {FORGOTTEN_LABEL[kind]}
            </label>
          ))}
        </div>
      </Group>
    </>
  );
}

/** How GitHub names its rate limits, as shown here. */
const LIMIT_LABELS: Record<string, string> = {
  core: "REST",
  graphql: "GraphQL",
  search: "Search",
  code_search: "Code search",
};

function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The GitHub rate limits, what this server sent against them in the last hour, and recent refusals. */
function GitHubUsageSettings() {
  const { data, error } = useGitHubUsage();
  const sentBy = (resource: string) =>
    (data?.requests ?? []).filter((tally) => tally.resource === resource).reduce((sum, tally) => sum + tally.points, 0);
  return (
    <Group
      title="GitHub rate limits"
      help="Shared by everything signed in to your GitHub account, such as the gh CLI, agents and editors, so the account can use more than this server sent. Answers that GitHub says have not changed are free."
    >
      {data && data.limits.length === 0 && <p className="text-sm text-muted-foreground">No GitHub requests yet.</p>}
      {data && data.limits.length > 0 && (
        <ul className="space-y-0.5 text-sm">
          {data.limits.map((limit) => (
            <li key={limit.resource} className="flex justify-between gap-3">
              <span>{LIMIT_LABELS[limit.resource] ?? limit.resource}</span>
              <span className="text-muted-foreground tabular-nums">
                {limit.used} of {limit.limit} used, {sentBy(limit.resource)} by {APP_NAME} in the last hour, resets{" "}
                {clockTime(limit.resetAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {data && data.requests.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Requests in the last hour</summary>
          <ul className="space-y-0.5 pt-1">
            {data.requests.map((tally) => (
              <li key={`${tally.resource} ${tally.kind}`} className="flex justify-between gap-3">
                <span className="min-w-0 truncate font-mono text-xs" title={tally.kind}>
                  {tally.kind}
                </span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {tally.points} {tally.resource === "graphql" ? "points" : "counted"}, {tally.sent} sent
                  {tally.free > 0 && `, ${tally.free} free`}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {data && data.refusals.length > 0 && (
        <div className="space-y-0.5 pt-1 text-sm">
          <p className="font-medium">Refused by GitHub</p>
          <ul className="space-y-1">
            {data.refusals.map((refusal) => (
              <li key={`${refusal.at} ${refusal.kind}`}>
                <span className="tabular-nums">{clockTime(refusal.at)}</span>{" "}
                {refusal.secondary ? "secondary limit" : `${LIMIT_LABELS[refusal.resource] ?? refusal.resource} limit`},
                paused until {clockTime(refusal.until)}: <span className="font-mono text-xs">{refusal.kind}</span>
                {refusal.message && <p className="text-xs text-muted-foreground">{refusal.message}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ErrorText error={error} />
    </Group>
  );
}

/** Size of the server's response cache, with a button that empties it. */
function CacheSettings() {
  const { data, error } = useCacheStats();
  const clear = useClearCache();
  const [confirming, setConfirming] = useState(false);
  const kinds = data?.kinds.filter((kind) => kind.entries > 0) ?? [];
  return (
    <Group
      title="Cache"
      help="GitHub responses, CI reports and AI summaries kept on the machine that runs the server, so pages open fast. Old entries are removed on their own. Clearing keeps the settings and paired devices."
    >
      {data && kinds.length === 0 && <p className="text-sm text-muted-foreground">Nothing cached.</p>}
      {kinds.length > 0 && (
        <ul className="space-y-0.5 text-sm">
          {kinds.map((kind) => (
            <li key={kind.label} className="flex justify-between gap-3">
              <span>{kind.label}</span>
              <span className="text-muted-foreground tabular-nums">
                {kind.entries} {kind.entries === 1 ? "entry" : "entries"}, {formatBytes(kind.bytes)}
                {kind.keepDays !== null && `, kept ${kind.keepDays} days`}
              </span>
            </li>
          ))}
        </ul>
      )}
      {confirming ? (
        <div className="space-y-2 pt-1">
          <p className="text-sm">
            AI summaries and commit explanations are lost and must be asked for again, which uses the AI provider. CI
            reports and GitHub responses are downloaded again when next needed.
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={clear.isPending}
              onClick={() => clear.mutate(undefined, { onSettled: () => setConfirming(false) })}
            >
              <Trash2 /> Clear cache
            </Button>
            <Button variant="outline" size="sm" disabled={clear.isPending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3 pt-1">
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            <Trash2 /> Clear cache
          </Button>
          {data && <span className="text-xs text-muted-foreground">{formatBytes(data.bytes)} on disk</span>}
        </div>
      )}
      <ErrorText error={error ?? clear.error} />
    </Group>
  );
}

/** Clone paths of a row: its first clone and any other clone of the same repo. */
function clonePaths(row: RepoRow): string[] {
  if (!row.local) return [];
  return [...new Set([row.local.path, ...row.local.worktrees.flatMap((worktree) => worktree.clone ?? [])])];
}

/**
 * Every repo on the board, with a switch to show or hide it and a button to take it off the board.
 * Hiding keeps it in the Repositories tab behind "Show hidden"; removing leaves out its clones (or
 * stops tracking a GitHub-only repo), without touching anything on disk.
 */
function BoardRepos({ config, onSave, rows }: CategoryProps & { rows: RepoRow[] }) {
  const [needle, setNeedle] = useState("");
  const hidden = new Set(config.hidden);
  const text = needle.trim().toLowerCase();
  const shown = rows.filter(
    (row) => !text || `${row.owner}/${row.name} ${row.local?.path ?? ""}`.toLowerCase().includes(text),
  );
  const setHidden = (row: RepoRow, hide: boolean) =>
    onSave({
      ...config,
      hidden: hide ? [...new Set([...config.hidden, row.key])] : config.hidden.filter((key) => key !== row.key),
    });
  const removeRow = (row: RepoRow) => {
    const slug = row.remote?.slug.toLowerCase();
    onSave({
      ...config,
      excluded: [...new Set([...config.excluded, ...clonePaths(row)])],
      remoteOnly: config.remoteOnly.filter((item) => item.toLowerCase() !== slug),
      hidden: config.hidden.filter((key) => key !== row.key),
    });
  };
  return (
    <Group
      title={`On the board ${rows.length}`}
      help="Untick a repository to hide it from the board and the attention lists. Remove takes it off the board; its folder stays on disk."
    >
      {rows.length > 8 && (
        <Input
          value={needle}
          onChange={(event) => setNeedle(event.target.value)}
          placeholder="Filter repositories"
          aria-label="Filter repositories on the board"
        />
      )}
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">No repositories yet. Add a folder or a repository above.</p>
      ) : (
        <ul className="max-h-80 divide-y overflow-y-auto rounded-lg border">
          {shown.map((row) => (
            <li key={row.key} className="flex items-center gap-2 py-1 pl-3 pr-1">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input
                  type="checkbox"
                  checked={!hidden.has(row.key)}
                  onChange={(event) => setHidden(row, !event.target.checked)}
                />
                <span className="min-w-0 flex-1">
                  <span className={cn("block truncate text-sm", hidden.has(row.key) && "text-muted-foreground")}>
                    {row.owner}/{row.name}
                  </span>
                  <span className="block truncate font-mono text-xs text-muted-foreground" title={row.local?.path}>
                    {row.local?.path ?? "GitHub only"}
                  </span>
                </span>
              </label>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${row.owner}/${row.name} from the board`}
                title="Remove from the board (the folder stays on disk)"
                onClick={() => removeRow(row)}
              >
                <Trash2 />
              </Button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-3 py-2 text-xs text-muted-foreground">No repository matches</li>}
        </ul>
      )}
    </Group>
  );
}

/**
 * A button that, once clicked, takes the next key press as a new combo. Escape or leaving it
 * cancels. The key press stops here, so it does not also run the action it is bound to.
 */
function ComboRecorder({ label, onRecord }: { label: string; onRecord: (combo: string) => void }) {
  const [recording, setRecording] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      setRecording(false);
      return;
    }
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      setRecording(false); // keep the keyboard able to leave
      return;
    }
    const combo = comboOf(event.nativeEvent);
    if (!combo) return; // a modifier on its own: wait for the key
    setRecording(false);
    onRecord(combo);
  };
  return (
    <Button
      variant={recording ? "secondary" : "ghost"}
      size="xs"
      aria-label={recording ? `Press the keys for ${label}` : `Add a shortcut for ${label}`}
      data-recording={recording || undefined}
      onClick={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={onKeyDown}
    >
      {recording ? (
        "Press keys"
      ) : (
        <>
          <Plus /> Add
        </>
      )}
    </Button>
  );
}

const SCOPE_ORDER: ShortcutScope[] = ["any", "board", "repo", "list", "issue", "pull"];
const SCOPE_LABEL: Record<ShortcutScope, string> = {
  any: "Everywhere",
  board: "Everywhere except a repository page",
  repo: "Repository page",
  list: "Lists of pull requests and issues",
  issue: "Issue page",
  pull: "Pull request page",
};

function ShortcutSettings({ config, onSave }: CategoryProps) {
  const [error, setError] = useState<string | null>(null);
  const { shortcuts } = config;
  const save = (action: ShortcutAction, combos: string[]) =>
    onSave({ ...config, shortcuts: { ...shortcuts, [action]: combos } });
  const record = (action: ShortcutAction) => (combo: string) => {
    if (shortcuts[action].includes(combo)) return setError(null);
    // a board and a repo shortcut may share a key, since only one of them works on any page
    const owner = (Object.keys(shortcuts) as ShortcutAction[]).find(
      (other) => shortcuts[other].includes(combo) && shortcutsClash(other, action),
    );
    if (owner) {
      setError(`${formatCombo(combo)} is already used by "${SHORTCUT_ACTIONS[owner]}". Remove it there first.`);
      return;
    }
    setError(null);
    save(action, [...shortcuts[action], combo]);
  };
  const isDefault = JSON.stringify(shortcuts) === JSON.stringify(DEFAULT_SHORTCUTS);
  return (
    <Group
      title="Keyboard shortcuts"
      help={
        <>
          Click Add and press the keys. A single key, such as <Kbd combo="c" />, works while you are not typing in a box
          and no dialog is open; a combo with <Kbd combo="mod" /> works everywhere. The repository page has its own
          shortcuts, which can share keys with the board's.
        </>
      }
    >
      {SCOPE_ORDER.map((scope) => (
        <section key={scope} className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">{SCOPE_LABEL[scope]}</h4>
          <ul className="divide-y rounded-lg border">
            {(Object.keys(SHORTCUT_ACTIONS) as ShortcutAction[])
              .filter((action) => shortcutScope(action) === scope)
              .map((action) => (
                <li key={action} className="flex flex-wrap items-center gap-2 py-1.5 pl-3 pr-1.5">
                  <span className="min-w-0 flex-1 text-sm">{SHORTCUT_ACTIONS[action]}</span>
                  {shortcuts[action].map((combo) => (
                    <span key={combo} className="inline-flex items-center rounded-md border bg-muted/50 pl-1.5">
                      <kbd className="font-sans text-xs">{formatCombo(combo)}</kbd>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Remove ${formatCombo(combo)} from ${SHORTCUT_ACTIONS[action]}`}
                        onClick={() =>
                          save(
                            action,
                            shortcuts[action].filter((item) => item !== combo),
                          )
                        }
                      >
                        <X />
                      </Button>
                    </span>
                  ))}
                  <ComboRecorder label={SHORTCUT_ACTIONS[action]} onRecord={record(action)} />
                </li>
              ))}
          </ul>
        </section>
      ))}
      <ErrorText error={error} />
      <Button
        variant="outline"
        size="sm"
        disabled={isDefault}
        onClick={() => {
          setError(null);
          onSave({ ...config, shortcuts: DEFAULT_SHORTCUTS });
        }}
      >
        <RotateCcw /> Restore defaults
      </Button>
    </Group>
  );
}

function Kbd({ combo }: { combo: string }) {
  return <kbd className="rounded border bg-muted/50 px-1 font-sans">{formatCombo(combo)}</kbd>;
}

/** A text box saved when it loses focus, so typing does not save on every key. */
function InstructionsField({
  label,
  placeholder,
  value,
  onSave,
}: {
  label: string;
  placeholder: string;
  value: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  // a change saved elsewhere (another browser) shows up here
  useEffect(() => setDraft(value), [value]);
  return (
    <Field label={label}>
      <textarea
        className={TEXTAREA}
        value={draft}
        maxLength={MAX_INSTRUCTIONS}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => draft.trim() !== value && onSave(draft)}
      />
    </Field>
  );
}

/** A shell command to copy, in a code box. */
function Command({ children }: { children: string }) {
  return <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">{children}</code>;
}

/**
 * How to install Ollama, start it and download a model. `open` shows the steps without a click,
 * for when Ollama is chosen but not running or has no models yet.
 */
function OllamaHelp({ open = false }: { open?: boolean }) {
  const link = "text-foreground underline underline-offset-2 hover:text-primary";
  return (
    <details open={open} className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium text-foreground">Setting up Ollama</summary>
      <ol className="mt-2 list-decimal space-y-1.5 pl-4">
        <li>
          Install it from{" "}
          <a href="https://ollama.com/download" target="_blank" rel="noreferrer" className={link}>
            ollama.com/download
          </a>{" "}
          (macOS, Windows and Linux), or on a Mac with <Command>brew install ollama</Command>.
        </li>
        <li>
          Start it: open the Ollama app, or run <Command>ollama serve</Command> in a terminal. It listens on
          127.0.0.1:11434 of the machine that runs {APP_NAME}.
        </li>
        <li>
          Download a model from the{" "}
          <a href="https://ollama.com/search" target="_blank" rel="noreferrer" className={link}>
            model library
          </a>
          , for example <Command>ollama pull llama3.2</Command> for a small, fast one or{" "}
          <Command>ollama pull qwen3:14b</Command> for better answers on a machine with 16 GB of memory or more.
        </li>
        <li>Come back here and choose the model; the list fills in once Ollama is running.</li>
      </ol>
      <p className="mt-2">
        Everything stays on this machine. See the{" "}
        <a
          href="https://github.com/ollama/ollama/blob/main/README.md"
          target="_blank"
          rel="noreferrer"
          className={link}
        >
          Ollama documentation
        </a>{" "}
        for more.
      </p>
    </details>
  );
}

/** Provider and model for one AI feature. A model chosen earlier stays selectable while Ollama is not running. */
function ProviderPicker({
  choice,
  status,
  onChange,
}: {
  choice: AiChoice;
  status: AiStatus | undefined;
  onChange: (choice: AiChoice) => void;
}) {
  const models = [...new Set([...(status?.ollamaModels ?? []), choice.ollamaModel].filter(Boolean))];
  const { provider } = choice;
  const cli = provider === "claude" || provider === "codex" || provider === "copilot";
  const missing =
    cli && status && !status[provider]
      ? `The ${provider} CLI was not found on this machine.`
      : choice.provider === "ollama" && status && !status.ollama
        ? "Ollama is not running on this machine."
        : choice.provider === "ollama" && !choice.ollamaModel
          ? "Choose a model to turn this on."
          : null;
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Choice<AiProviderId>
          label="Provider"
          value={choice.provider}
          choices={AI_PROVIDERS}
          onChange={(provider) => onChange({ ...choice, provider })}
        />
        {choice.provider === "claude" && (
          <Choice<ClaudeModelId>
            label="Model"
            value={choice.claudeModel}
            choices={CLAUDE_MODELS}
            onChange={(claudeModel) => onChange({ ...choice, claudeModel })}
          />
        )}
        {choice.provider === "codex" && (
          <Choice<CodexModelId>
            label="Model"
            value={choice.codexModel}
            choices={CODEX_MODELS}
            onChange={(codexModel) => onChange({ ...choice, codexModel })}
          />
        )}
        {choice.provider === "copilot" && (
          <Choice<CopilotModelId>
            label="Model"
            value={choice.copilotModel}
            choices={COPILOT_MODELS}
            onChange={(copilotModel) => onChange({ ...choice, copilotModel })}
          />
        )}
        {choice.provider === "ollama" && (
          <Field label="Model">
            <select
              className={SELECT}
              value={choice.ollamaModel}
              onChange={(event) => onChange({ ...choice, ollamaModel: event.target.value })}
            >
              <option value="">Choose a model</option>
              {models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </Field>
        )}
        {choice.provider !== "none" && (
          <Choice<AiEffort>
            label="Reasoning effort"
            value={effectiveEffort(choice)}
            choices={
              Object.fromEntries(effortsFor(choice.provider).map((id) => [id, AI_EFFORTS[id]])) as Record<
                AiEffort,
                string
              >
            }
            onChange={(effort) => onChange({ ...choice, effort })}
          />
        )}
      </div>
      {choice.provider === "ollama" && effectiveEffort(choice) !== "default" && (
        <p className="text-xs text-muted-foreground">
          Thinking on or off works for models that can think; Low to High only for some, such as gpt-oss.
        </p>
      )}
      {choice.provider === "copilot" && effectiveEffort(choice) !== "default" && (
        <p className="text-xs text-muted-foreground">Which levels work depends on the model.</p>
      )}
      {missing && <p className="text-xs text-warn">{missing}</p>}
      {provider === "ollama" && status && (!status.ollama || status.ollamaModels.length === 0) && <OllamaHelp open />}
    </>
  );
}

/**
 * Who writes summaries and commit messages, and what they are told besides the built-in
 * instructions. Each is off until chosen: it sends code to the provider.
 */
function AiSettings({ config, onSave, enabled }: CategoryProps & { enabled: boolean }) {
  const { data: status } = useAiStatus(enabled);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Claude uses the claude CLI and its login, and sends what it is asked about to Anthropic. Ollama runs a model on
        this machine. Your instructions are added to the built-in ones, for example the language to answer in.
      </p>
      <OllamaHelp />
      <Group
        title="Summaries"
        help="Of pull requests, commits and failed runs, and standups and release notes, written when you ask for one. A summary written earlier stays until you write it again."
      >
        <ProviderPicker
          choice={config.summaryAi}
          status={status}
          onChange={(summaryAi) => onSave({ ...config, summaryAi })}
        />
        {config.summaryAi.provider !== "none" && (
          <div className="space-y-2 pt-1">
            <InstructionsField
              label="Your instructions for pull requests"
              placeholder="Point out changes to the public API."
              value={config.pullInstructions}
              onSave={(pullInstructions) => onSave({ ...config, pullInstructions })}
            />
            <InstructionsField
              label="Your instructions for failed runs"
              placeholder="Our flaky tests are marked @flaky; say when one of them failed."
              value={config.runInstructions}
              onSave={(runInstructions) => onSave({ ...config, runInstructions })}
            />
            <InstructionsField
              label="Your instructions for standups and release notes"
              placeholder="Keep it to five points. Mention issue numbers."
              value={config.writingInstructions}
              onSave={(writingInstructions) => onSave({ ...config, writingInstructions })}
            />
          </div>
        )}
      </Group>
      <Group
        title="Commit messages"
        help="A title and description, or a review, for the files you are about to commit, written from their diff when you ask. A small, fast model is usually enough."
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.commitUsesSummaryAi}
            onChange={(event) => onSave({ ...config, commitUsesSummaryAi: event.target.checked })}
          />
          Use the same provider and model as for summaries
        </label>
        {!config.commitUsesSummaryAi && (
          <ProviderPicker
            choice={config.commitAi}
            status={status}
            onChange={(commitAi) => onSave({ ...config, commitAi })}
          />
        )}
        {commitChoice(config).provider !== "none" && (
          <div className="pt-1">
            <InstructionsField
              label="Your instructions"
              placeholder="Use Conventional Commits: start the title with feat:, fix: or chore:."
              value={config.commitInstructions}
              onSave={(commitInstructions) => onSave({ ...config, commitInstructions })}
            />
          </div>
        )}
      </Group>
      <Group
        title="Coding agent"
        help="A Hand to agent button on failed runs, failed tests and issues. It opens your terminal in a worktree with Claude Code or Codex running on a prompt built from the failure or the issue, which you can read and change first. The agent runs with your own setup and asks before it acts as it normally does; the prompt holds text from GitHub that anyone may have written."
      >
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.agentHandoff}
            onChange={(event) => onSave({ ...config, agentHandoff: event.target.checked })}
          />
          Offer to hand failures and issues to a coding agent
        </label>
        {config.agentHandoff && (
          <div className="space-y-2 pt-1">
            <Field label="Agent">
              <select
                className={SELECT}
                value={config.agent}
                onChange={(event) => onSave({ ...config, agent: event.target.value as AgentId })}
              >
                {(Object.entries(AGENTS) as [AgentId, string][]).map(([id, name]) => (
                  <option key={id} value={id} disabled={status !== undefined && !status[id]}>
                    {status !== undefined && !status[id] ? `${name} (not found)` : name}
                  </option>
                ))}
              </select>
            </Field>
            <InstructionsField
              label="Your instructions for failed runs and tests"
              placeholder="Run the tests with uv run pytest."
              value={config.agentRunInstructions}
              onSave={(agentRunInstructions) => onSave({ ...config, agentRunInstructions })}
            />
            <InstructionsField
              label="Your instructions for issues"
              placeholder="Write a failing test first."
              value={config.agentIssueInstructions}
              onSave={(agentIssueInstructions) => onSave({ ...config, agentIssueInstructions })}
            />
          </div>
        )}
      </Group>
    </>
  );
}

/** One look setting of this browser, as side-by-side buttons. */
function SettingButtons<K extends string>({
  title,
  help,
  setting,
}: {
  title: string;
  help?: string;
  setting: Setting<K>;
}) {
  const value = useSetting(setting);
  return (
    <Group title={title} help={help}>
      <Segmented
        label={title}
        value={value}
        options={(Object.entries(setting.labels) as [K, string][]).map(([id, name]) => ({ value: id, label: name }))}
        onChange={(next) => setSetting(setting, next)}
      />
    </Group>
  );
}

/** A small window drawn in the colours of one theme: title bar, sidebar, lines of text and two buttons. */
function ThemePreview({ theme, name }: { theme: Exclude<ThemeChoice, "system">; name: string }) {
  const palette = useSetting(PALETTE);
  return (
    <div
      data-theme={theme}
      // Light and Dark show the palette picked below, as the page does; named themes ignore it
      data-palette={isNamedTheme(theme) ? undefined : palette}
      className="flex h-24 flex-col bg-background text-foreground"
    >
      <div className="flex items-center gap-2 bg-card px-2 py-1">
        <span className="min-w-0 flex-1 truncate text-left text-xs font-semibold">{name}</span>
        {(["bg-ok", "bg-warn", "bg-bad", "bg-info"] as const).map((colour) => (
          <span key={colour} className={cn("size-1.5 shrink-0 rounded-full", colour)} />
        ))}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-1/5 flex-col gap-1 border-e border-sidebar-border bg-sidebar px-1.5 py-2">
          <span className="h-1 rounded-full bg-sidebar-primary" />
          <span className="h-1 rounded-full bg-sidebar-foreground/50" />
          <span className="h-1 rounded-full bg-sidebar-foreground/50" />
        </div>
        <div className="flex flex-1 flex-col gap-1 px-2 py-2">
          <span className="h-1 w-3/4 rounded-full bg-foreground/70" />
          <span className="h-1 w-1/2 rounded-full bg-muted-foreground/60" />
          <span className="h-1 w-3/5 rounded-full bg-muted-foreground/60" />
          <span className="mt-auto flex gap-1.5">
            <span className="h-3 w-1/3 rounded-sm bg-primary" />
            <span className="h-3 w-1/3 rounded-sm bg-accent" />
          </span>
        </div>
      </div>
    </div>
  );
}

/** Every theme as a card showing its colours; System shows light and dark split across the corner. */
function ThemeCards({ value, onChange }: { value: ThemeChoice; onChange: (theme: ThemeChoice) => void }) {
  return (
    <fieldset aria-label="Theme" className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3">
      {(Object.entries(THEMES) as [ThemeChoice, string][]).map(([id, name]) => (
        <button
          key={id}
          type="button"
          aria-pressed={id === value}
          title={name}
          onClick={() => onChange(id)}
          className={cn(
            "overflow-hidden rounded-lg border outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            id === value ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : "hover:border-ring",
          )}
        >
          {id === "system" ? (
            <div className="relative">
              <ThemePreview theme="light" name={name} />
              <div className="absolute inset-0 [clip-path:polygon(100%_0,100%_100%,0_100%)]">
                <ThemePreview theme="dark" name={name} />
              </div>
            </div>
          ) : (
            <ThemePreview theme={id} name={name} />
          )}
        </button>
      ))}
    </fieldset>
  );
}

/** Theme, palette, text size, widths and diff colours. Kept in this browser, so a phone and a desktop can differ. */
function AppearanceSettings() {
  const theme = useTheme();
  const syntax = useSetting(DIFF_SYNTAX);
  return (
    <>
      <Group title="Theme" help="System follows the light or dark setting of this device.">
        <ThemeCards value={theme} onChange={setTheme} />
      </Group>
      {!isNamedTheme(theme) && (
        <SettingButtons
          title="Colours"
          help="Tints the page and colours its main buttons, in light and dark."
          setting={PALETTE}
        />
      )}
      <SettingButtons title="Text size" help="Scales the whole page." setting={FONT_SIZE} />
      <SettingButtons
        title="Page width"
        help="How wide the board and its pages grow on a large screen. Full uses the whole window."
        setting={PAGE_WIDTH}
      />
      <SettingButtons
        title="File list width"
        help="The list of changed files next to the diff of a worktree, a commit or a pull request. It never takes more than half of the panel, or a quarter on a pull request page."
        setting={FILE_LIST_WIDTH}
      />
      <Group title="Diff viewer" help="Colours of the code in diffs of pull requests and of worktree changes.">
        <div className="grid grid-cols-2 gap-2">
          <Choice
            label="Syntax colours"
            value={syntax}
            choices={DIFF_SYNTAX.labels}
            onChange={(next) => setSetting(DIFF_SYNTAX, next)}
          />
        </div>
      </Group>
      <SettingButtons
        title="Layout"
        help="Also changed by the Unified and Side by side buttons above any diff; the last choice is kept."
        setting={DIFF_LAYOUT}
      />
      <SettingButtons title="Long lines" help="Scroll sideways, or wrap onto the next line." setting={DIFF_WRAP} />
      <SettingButtons
        title="Whitespace-only changes"
        help="Hide shows lines whose only change is indentation or spacing as unchanged, as git diff -w does."
        setting={DIFF_WHITESPACE}
      />
      <SettingButtons
        title="Changes inside a line"
        help="Marks the words or characters that changed within a changed line."
        setting={DIFF_WORDS}
      />
      <SettingButtons
        title="Added and removed lines"
        help="Blue and orange are easier to tell apart with red-green colour blindness."
        setting={DIFF_CHANGES}
      />
      <p className="text-xs text-muted-foreground">These are kept in this browser only.</p>
    </>
  );
}

export function SettingsDialog({
  open,
  config,
  rows,
  initialCategory,
  onClose,
  onSave,
}: {
  open: boolean;
  config: Config;
  /** Every repo on the board, hidden ones included. */
  rows: RepoRow[];
  /** The category to show on opening; the one shown last when missing. */
  initialCategory?: Category;
  onClose: () => void;
  onSave: (config: Config) => void;
}) {
  const [category, setCategory] = useState<Category>(initialCategory ?? "repositories");
  useEffect(() => {
    if (open && initialCategory) setCategory(initialCategory);
  }, [open, initialCategory]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex h-[min(42rem,90dvh)] flex-col gap-3 sm:max-w-3xl"
        // Escape while a shortcut is being recorded, or a group renamed, cancels that, not the dialog
        onEscapeKeyDown={(event) => {
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && (focused.dataset.recording || focused.dataset.editing)) {
            event.preventDefault();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Changes apply straight away.</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 sm:flex-row sm:gap-5">
          <nav aria-label="Settings categories" className="-mx-1 shrink-0 overflow-x-auto px-1 sm:w-40">
            <ul className="flex gap-1 sm:flex-col">
              {(Object.entries(CATEGORIES) as [Category, (typeof CATEGORIES)[Category]][]).map(
                ([id, { label, icon: Icon }]) => (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={id === category ? "page" : undefined}
                      onClick={() => setCategory(id)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        id === category
                          ? "bg-muted font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                      {label}
                    </button>
                  </li>
                ),
              )}
            </ul>
          </nav>
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1 pb-1">
            {category === "general" && <GeneralSettings config={config} onSave={onSave} />}
            {category === "repositories" && <RepositorySettings config={config} onSave={onSave} rows={rows} />}
            {category === "groups" && <GroupSettings config={config} onSave={onSave} rows={rows} />}
            {category === "health" && <HealthSettings config={config} onSave={onSave} />}
            {category === "shortcuts" && <ShortcutSettings config={config} onSave={onSave} />}
            {category === "ai" && <AiSettings config={config} onSave={onSave} enabled={open} />}
            {category === "appearance" && <AppearanceSettings />}
            {category === "maintenance" && (
              <>
                <Group title="Tools" help="Found on the machine that runs the server. git and gh are required.">
                  <ToolChecks />
                </Group>
                <GitHubUsageSettings />
                <CacheSettings />
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
