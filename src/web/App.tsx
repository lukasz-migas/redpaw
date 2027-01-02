import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  Bell,
  CirclePlus,
  CloudDownload,
  Eye,
  FilePenLine,
  FolderSync,
  Gauge,
  GitBranchMinus,
  History,
  ListRestart,
  RefreshCw,
  Search,
  Settings,
  Smartphone,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import {
  buildAttention,
  buildRows,
  clonePaths,
  findRow,
  localKey,
  pinId,
  type RepoRow,
  remoteKey,
  reuseRows,
} from "../shared/board.ts";
import { findGroup, groupRows, inGroup } from "../shared/groups.ts";
import { buildQueue, isPutAway, isWaiting } from "../shared/nextUp.ts";
import { waitingForYou } from "../shared/releaseRun.ts";
import {
  APP_NAME,
  EDITORS,
  type Pin,
  REPO_URL,
  type RepoGroup,
  SHORTCUT_ACTIONS,
  type ShortcutAction,
  shortcutScope,
  TERMINALS,
} from "../shared/types.ts";
import { useAlerts } from "./alerts.ts";
import {
  ago,
  retryQueued,
  useCollisions,
  useConfig,
  useNow,
  useRefresh,
  useRetries,
  useSaveConfig,
  useSession,
  useSnapshot,
} from "./api.ts";
import { BoardSlugs } from "./boardSlugs.ts";
import { AlertsDialog, AlertToasts } from "./components/AlertsDialog.tsx";
import { BoardNavigation, TAB_SHORTCUT } from "./components/BoardNavigation.tsx";
import {
  AttentionTab,
  IssuesTab,
  LocalTab,
  PullQueueTab,
  PullsTab,
  ReviewsTab,
  scopeIssues,
} from "./components/BoardTabs.tsx";
import { BulkDialog } from "./components/BulkDialog.tsx";
import { CiFailures } from "./components/CiFailures.tsx";
import {
  CommandPalette,
  isRepoCommand,
  type PaletteContext,
  repoShortcutItem,
  runRepoCommand,
} from "./components/CommandPalette.tsx";
import { DepsTab } from "./components/DepsTab.tsx";
import { DraftsDialog } from "./components/DraftsDialog.tsx";
import { FilterBox } from "./components/FilterBox.tsx";
import { ForgottenWork } from "./components/ForgottenWork.tsx";
import { GroupPicker } from "./components/GroupPicker.tsx";
import { OnboardingDialog, onboardingSeen } from "./components/OnboardingDialog.tsx";
import { ActivityLoading, DetailLoading, ListLoading, ReleaseLoading } from "./components/PageLoading.tsx";
import { PairPage } from "./components/PairPage.tsx";
import { PinDialog } from "./components/PinDialog.tsx";
import { PinsTab } from "./components/PinsTab.tsx";
import { PruneDialog } from "./components/PruneDialog.tsx";
import { HealthRepairQueue } from "./components/RepoHealth.tsx";
import { RepoTable } from "./components/RepoTable.tsx";
import type { Category as SettingsCategory } from "./components/SettingsDialog.tsx";
import { NothingFoundPanel, SetupPanel } from "./components/SetupPanel.tsx";
import { Toaster } from "./components/Toaster.tsx";
import { WhatsNewDialog } from "./components/WhatsNewDialog.tsx";
import type { WorkflowDispatchSelection } from "./components/WorkflowDispatchDialog.tsx";
import { type DraftDestination, useDraftEditorFocus } from "./draftResume.ts";
import { goToPullBeside, requestMerge } from "./listPlace.ts";
import {
  canGoBack,
  groupHref,
  hashQuery,
  lastTabHref,
  navigate,
  openOverlay,
  pairCode,
  parseRoute,
  rememberTab,
  setHashQuery,
  TAB_LABEL,
  type Tab,
  useGroup,
  useHashQuery,
  useRoute,
  useTab,
  withQuery,
} from "./route.ts";
import { currentPullRow, moveRow, openRowOnGitHub } from "./rowNav.ts";
import { actionFor, comboOf, emitShortcut, formatCombo, shortcutHint } from "./shortcuts.ts";
import { useTabMark } from "./tabMark.ts";
import { setDark, useApplyTheme, useDark } from "./theme.ts";
import { onOpenFailedHistory, showToast, timeOfDay } from "./toast.ts";
import { markWhatsNewSeen, unseenReleases, WHATS_NEW, type WhatsNewRelease, whatsNewSeen } from "./whatsNew.ts";

/** The toolbar's menu of actions on every repository of the board, or of the group shown. */
const MENU =
  "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-56 overflow-y-auto rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md";
const MENU_ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 outline-none select-none data-highlighted:bg-muted data-disabled:opacity-50";

/** Loaded on first use: the diff viewer they bring is far heavier than the rest of the app. */
const PullPage = lazy(() => import("./components/PullPage.tsx").then((module) => ({ default: module.PullPage })));
const RunPage = lazy(() => import("./components/RunPage.tsx").then((module) => ({ default: module.RunPage })));
const IssuePage = lazy(() => import("./components/IssuePage.tsx").then((module) => ({ default: module.IssuePage })));
const RepoPage = lazy(() => import("./components/RepoPage.tsx").then((module) => ({ default: module.RepoPage })));
// tabs and dialogs most visits never open, kept out of the board's own chunk
const ActivityTab = lazy(() =>
  import("./components/ActivityTab.tsx").then((module) => ({ default: module.ActivityTab })),
);
const ReleasesTab = lazy(() =>
  import("./components/ReleasesTab.tsx").then((module) => ({ default: module.ReleasesTab })),
);
const MultiCommitDialog = lazy(() =>
  import("./components/MultiCommitDialog.tsx").then((module) => ({ default: module.MultiCommitDialog })),
);

/** Stands in for a dialog whose chunk failed to load: each time it opens, says so and closes again. */
function LoadFailed({ open, name, onClose }: { open: boolean; name: string; onClose: () => void }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: onClose is recreated every render; only opening should act
  useEffect(() => {
    if (!open) return;
    showToast("error", `Could not load ${name}. Reload the page to try again.`);
    onClose();
  }, [open]);
  return null;
}

/**
 * A dialog whose chunk loads on first use. When the chunk cannot load (the server was updated since
 * the page opened, or the connection dropped), the dialog closes again with a toast rather than
 * taking the board down. `preload` fetches the chunk ahead of time and never throws.
 */
function lazyDialog<P extends { open: boolean; onClose: () => void }>(
  load: () => Promise<ComponentType<P>>,
  name: string,
) {
  return {
    Dialog: lazy(() =>
      load().then(
        (Dialog) => ({ default: Dialog }),
        () => ({ default: (props: P) => <LoadFailed open={props.open} name={name} onClose={props.onClose} /> }),
      ),
    ),
    preload: () => void load().catch(() => {}),
  };
}

// settings, issue creation (with its markdown editor) and pairing (with its QR code) open on demand
const settings = lazyDialog(() => import("./components/SettingsDialog.tsx").then((m) => m.SettingsDialog), "settings");
const newIssue = lazyDialog(() => import("./components/IssueDialog.tsx").then((m) => m.IssueDialog), "the issue form");
const remote = lazyDialog(() => import("./components/RemoteDialog.tsx").then((m) => m.RemoteDialog), "remote access");
const actionHistory = lazyDialog(
  () => import("./components/ActionHistoryDialog.tsx").then((m) => m.ActionHistoryDialog),
  "the action history",
);
const ActionHistoryDialog = actionHistory.Dialog;
const operations = lazyDialog(
  () => import("./components/OperationsDialog.tsx").then((m) => m.OperationsDialog),
  "operations",
);
const OperationsDialog = operations.Dialog;
const SettingsDialog = settings.Dialog;
const IssueDialog = newIssue.Dialog;
const RemoteDialog = remote.Dialog;
const WorkflowDispatchDialog = lazyDialog(
  () => import("./components/WorkflowDispatchDialog.tsx").then((m) => m.WorkflowDispatchDialog),
  "the workflow form",
).Dialog;
/** How long after the board shows that the dialogs' chunks start loading in the background. */
const PRELOAD_DIALOGS_MS = 2_000;
/** No sections by group while one is picked; one array, so the memo of the table holds. */
const NO_GROUPS: RepoGroup[] = [];

/** Shown while a dialog's chunk loads; its role keeps single-key shortcuts quiet meanwhile. */
function DialogLoading() {
  return (
    <div
      role="dialog"
      aria-busy="true"
      aria-label="Loading"
      className="fixed inset-0 z-50 grid place-items-center bg-black/10 text-sm text-muted-foreground"
    >
      Loading
    </div>
  );
}

/** True from the first time `open` is true, so a lazy dialog loads on first use and then stays mounted to animate its closing. */
function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened;
}

/** The board tab each "go to" shortcut opens. */
const TAB_ACTIONS: Partial<Record<ShortcutAction, Tab>> = Object.fromEntries(
  Object.entries(TAB_SHORTCUT).map(([tab, action]) => [action, tab]),
);

/** True while the user is interacting with a field, menu or dialog that uses plain keys. */
function shortcutsBlocked(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"]')) return true;
  return (
    target instanceof HTMLElement &&
    // a tick box takes no text, so j and k still move on after ticking one
    (target.isContentEditable ||
      target.matches('input:not([type="checkbox"]), textarea, select') ||
      target.closest('[role="menu"]') !== null)
  );
}

function AppLoading({ label }: { label: string }) {
  return (
    <main className="mx-auto w-full max-w-(--page-width) px-4 py-6">
      <ListLoading label={label} />
    </main>
  );
}

/** A line above the board tabs about what it shows, with buttons to change that. */
function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn/10 p-3 text-sm">
      <TriangleAlert className="size-4 shrink-0 text-warn" />
      {children}
    </p>
  );
}

/** The board for this machine and for paired devices; anything else gets the pairing screen. */
export function App() {
  useApplyTheme();
  const session = useSession();
  if (!session) return <AppLoading label={`Opening ${APP_NAME}`} />;
  if (!session.local && !session.paired) return <PairPage code={pairCode(window.location.hash)} />;
  return <Board local={session.local} readOnly={session.readOnly} />;
}

function Board({
  local,
  readOnly,
}: {
  /** The browser runs on the server's machine, where remote access is managed. */
  local: boolean;
  /** The server refuses changes from this browser, because its connection is not encrypted. */
  readOnly: boolean;
}) {
  const { snapshot, connected } = useSnapshot();
  const config = useConfig();
  const saveConfig = useSaveConfig();
  const { refresh, refreshing } = useRefresh();
  const now = useNow();
  const route = useRoute();
  const tab = useTab();
  const dark = useDark();
  const measureHeader = useCallback((header: HTMLElement | null) => {
    const board = header?.parentElement;
    if (!header || !board) return;

    // The sticky toolbar can wrap as its controls or the text size change.
    const measure = () =>
      board.style.setProperty("--board-header-height", `${header.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header, { box: "border-box" });
    return () => observer.disconnect();
  }, []);

  const [settingsOpen, setSettingsOpen] = useState(false);
  // the category the settings open on, when opened to edit the repo groups
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory | undefined>();
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [pinDialog, setPinDialog] = useState<{ open: boolean; key: string | null }>({ open: false, key: null });
  const [workflowDispatch, setWorkflowDispatch] = useState<WorkflowDispatchSelection | null>(null);
  const [issueDialog, setIssueDialog] = useState<{ open: boolean; key: string | null }>({ open: false, key: null });
  const [bulk, setBulk] = useState<"fetch" | "pull" | null>(null);
  const [pruning, setPruning] = useState(false);
  const [commitMany, setCommitMany] = useState<{ draft?: { path: string | null } } | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftResume, setDraftResume] = useState<{
    href: string;
    field: string;
    branch?: string;
    releaseReportVersion?: string;
  } | null>(null);
  useDraftEditorFocus(draftResume);
  useEffect(() => {
    if (!draftResume) return;
    const leave = () => {
      if (window.location.hash !== draftResume.href) setDraftResume(null);
    };
    window.addEventListener("hashchange", leave);
    return () => window.removeEventListener("hashchange", leave);
  }, [draftResume]);
  const activeDraft = draftResume && draftResume.href === window.location.hash ? draftResume : null;
  // bulk runs, recent outcomes and the retry queue in one panel (issue #186)
  const [operationsOpen, setOperationsOpen] = useState(false);
  // rate-limited GitHub writes waiting to be sent again (ADR 0028)
  const retries = useRetries();
  const retryCount = retries.filter(retryQueued).length;
  // a GitHub rate limit in force now, the one that lasts longest; its requests wait or are refused
  const limit = (snapshot?.rateLimits ?? [])
    .filter((pause) => Date.parse(pause.until) > now)
    .sort((a, b) => b.until.localeCompare(a.until))[0];
  const limitText = limit
    ? `${limit.reached}: GitHub requests wait until ${timeOfDay(limit.until)}. Merges, branch updates and auto-merges asked for meanwhile are queued to retry.`
    : "";
  // counts the openings from the toast of a failed action since the dialog last closed, each
  // showing failures only; 0 when opened otherwise
  const [historyFailed, setHistoryFailed] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // the welcome tour opens by itself on the first visit to the board in this browser; a link to a
  // page leaves it for a later visit, as the user came to do something there
  const [tourOpen, setTourOpen] = useState(() => !onboardingSeen() && !parseRoute(window.location.hash));
  // what changed since the last visit opens the same way, unless the tour does: a new user has
  // nothing to compare with, and closing the tour marks every change as seen
  // it holds the releases not seen yet, marked new in the dialog; [] when opened by hand
  const [whatsNew, setWhatsNew] = useState<WhatsNewRelease[] | null>(() => {
    if (!onboardingSeen() || parseRoute(window.location.hash)) return null;
    const unseen = unseenReleases(WHATS_NEW, whatsNewSeen());
    return unseen.length > 0 ? unseen : null;
  });
  // the Repositories tab keeps its filter and "show hidden" in its address, so back and reload keep them
  // elsewhere, the address the tab had last; "show hidden" also lets the palette list hidden repos
  const query = useHashQuery();
  const view = query.get("view");
  const attentionView = view === "pull-queue" || view === "health-queue" || view === "ci-failures" ? view : "inbox";
  const reposQuery = !route && tab === "repos" ? query : hashQuery(lastTabHref("repos"));
  const filter = reposQuery.get("q") ?? "";
  const showHidden = reposQuery.get("hidden") === "1";
  // the repo group every board tab is narrowed to, by name in the address (#112)
  const groupName = useGroup();
  const groups = config?.groups;
  const group = useMemo(() => findGroup(groups ?? [], groupName), [groups, groupName]);
  const settingsLoaded = useOpenedOnce(settingsOpen);
  const issueLoaded = useOpenedOnce(issueDialog.open);
  const remoteLoaded = useOpenedOnce(remoteOpen);
  const historyLoaded = useOpenedOnce(historyOpen);
  const operationsLoaded = useOpenedOnce(operationsOpen);
  /** Open the action history on its failed actions, from a toast or an error shown in a page. */
  const showFailedHistory = useCallback(() => {
    setHistoryFailed((count) => count + 1);
    setHistoryOpen(true);
  }, []);
  useEffect(() => onOpenFailedHistory(showFailedHistory), [showFailedHistory]);
  // fetched once the board is up, so the first open rarely waits on the network
  useEffect(() => {
    const timer = setTimeout(() => {
      settings.preload();
      newIssue.preload();
      if (local) remote.preload();
    }, PRELOAD_DIALOGS_MS);
    return () => clearTimeout(timer);
  }, [local]);

  // rebuilt only when the clones or the GitHub data change, not on the updates that only move a
  // timestamp; rows whose data is unchanged stay the same objects as on the screen, so the table
  // skips them. The ref is set after commit, so a render React throws away cannot become the baseline.
  const localRepos = snapshot?.local;
  const remoteRepos = snapshot?.remote;
  const committedRows = useRef<RepoRow[]>([]);
  const rows = useMemo(
    () =>
      localRepos && remoteRepos
        ? reuseRows(committedRows.current, buildRows({ local: localRepos, remote: remoteRepos }))
        : [],
    [localRepos, remoteRepos],
  );
  useEffect(() => {
    committedRows.current = rows;
  }, [rows]);
  const boardSlugs = useMemo(
    () => new Set(Object.entries(remoteRepos ?? {}).flatMap(([key, repo]) => [key, repo.slug.toLowerCase()])),
    [remoteRepos],
  );
  const hiddenKeys = config?.hidden;
  const hidden = useMemo(() => new Set(hiddenKeys ?? []), [hiddenKeys]);
  const shown = useMemo(() => rows.filter((row) => !hidden.has(row.key)), [rows, hidden]);
  // the clones of the repos shown, for alerts of new commits to pull; null until the first scan
  const localAt = snapshot?.localAt;
  const shownLocal = useMemo(
    () => (localAt && localRepos ? localRepos.filter((repo) => !hidden.has(localKey(repo))) : null),
    [localAt, localRepos, hidden],
  );
  // the repos the board tabs show: those of the group, when one is picked
  const grouped = useMemo(() => groupRows(shown, group), [shown, group]);
  // alerts cover every repo shown, whatever group the tabs are narrowed to
  const allAttention = useMemo(
    () => buildAttention(shown, snapshot?.viewer ?? null, snapshot?.inbox),
    [shown, snapshot?.viewer, snapshot?.inbox],
  );
  const attention = useMemo(
    () => (group ? buildAttention(grouped, snapshot?.viewer ?? null, snapshot?.inbox) : allAttention),
    [group, grouped, allAttention, snapshot?.viewer, snapshot?.inbox],
  );
  const collisions = useCollisions();
  const queue = useMemo(
    () =>
      buildQueue(attention, grouped, {
        viewer: snapshot?.viewer ?? null,
        collisions,
        greenMerges: snapshot?.greenMerges,
        seen: snapshot?.inboxSeen,
      }),
    [attention, grouped, collisions, snapshot?.viewer, snapshot?.greenMerges, snapshot?.inboxSeen],
  );
  const tableRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return groupRows(showHidden ? rows : shown, group).filter(
      (row) => !needle || `${row.owner}/${row.name}`.toLowerCase().includes(needle),
    );
  }, [rows, shown, showHidden, filter, group]);
  // repos of the board in each group, for the picker
  const groupCounts = useMemo(
    () => Object.fromEntries((groups ?? []).map((item) => [item.name, groupRows(shown, item).length])),
    [groups, shown],
  );

  const {
    alerts,
    toasts: alertToasts,
    dismissToast: dismissAlertToast,
    clear,
    notify,
    setNotify,
    issueAlertPreferences,
    setIssueAlert,
    commitAlertsOn,
    setCommitAlerts,
  } = useAlerts({
    pins: snapshot?.pinsAt ? snapshot.pins : null,
    reviews: snapshot?.remoteAt && snapshot.viewer ? allAttention.reviewRequested : null,
    run: snapshot ? (snapshot.releaseRun ?? null) : undefined,
    merges: snapshot ? (snapshot.greenMerges ?? []) : null,
    retries: snapshot ? (snapshot.retries ?? null) : null,
    issueNotifications: snapshot?.issueNotifications,
    local: shownLocal,
  });
  useTabMark(snapshot?.remoteAt ? shown : null, alerts);

  /** Row key of the repo the current page is about, if any. */
  const addressKey = route ? (route.page === "repo" ? route.key : route.slug.toLowerCase()) : null;
  const routeKey = findRow(rows, addressKey)?.key ?? addressKey;

  const routeId = route
    ? route.page === "pull" || route.page === "issue"
      ? route.number
      : route.page === "run"
        ? route.runId
        : null
    : null;

  // a page starts at its top
  // biome-ignore lint/correctness/useExhaustiveDependencies: the page and id are triggers, so a new page scrolls up
  useEffect(() => {
    if (routeKey) window.scrollTo(0, 0);
  }, [routeKey, route?.page, routeId]);

  // the "Board" link of a page leads back to the tab the user came from; after every render, since
  // the address can change without the tab changing (the repo of the Issues tab)
  useEffect(() => {
    if (!route) rememberTab(tab);
  });

  const editor = config?.editor;
  const terminal = config?.terminal;
  const openApps = useMemo(
    () => ({ editor: editor ? EDITORS[editor] : "editor", terminal: terminal ? TERMINALS[terminal] : "terminal" }),
    [editor, terminal],
  );
  const queryClient = useQueryClient();
  const hasRepos = Boolean(config && config.roots.length + config.repos.length + config.remoteOnly.length > 0);

  /** Do what the shortcut of `action` does, whether its key was pressed or it was chosen in the palette. */
  const runShortcut = useCallback(
    (action: ShortcutAction) => {
      const tab = TAB_ACTIONS[action];
      if (isRepoCommand(action)) {
        // pull, push and the like on the repo shown, as its palette item does
        const item = repoShortcutItem(action, rows.find((row) => row.key === routeKey) ?? null, openApps);
        if (item?.command) runRepoCommand(item.command, queryClient);
        else showToast("info", `"${SHORTCUT_ACTIONS[action]}" does not apply to this repository`);
      } else if (action === "search") setPaletteOpen((open) => !open);
      // only to a page of the app: the entry before could be another site, or there may be none
      else if (action === "back") {
        if (canGoBack()) window.history.back();
      } else if (action === "pullNext" || action === "pullPrevious") {
        const shown = parseRoute(window.location.hash);
        if (shown?.page !== "pull") return;
        const step = action === "pullNext" ? 1 : -1;
        const open = rows.find((row) => row.key === routeKey)?.remote?.pulls.map((pull) => pull.number) ?? [];
        if (!goToPullBeside(shown, open, step))
          showToast("info", `There is no ${step === 1 ? "next" : "previous"} pull request in the list`);
      } else if (action === "listMerge") {
        // the bar over the list merges the ticked ones, when there are any
        if (emitShortcut(action)) return;
        const row = currentPullRow();
        if (row) {
          requestMerge(row.getAttribute("href") ?? "");
          row.click();
        } else showToast("info", "Move to a pull request in the list first");
      }
      // these belong to a part of a page, which listens for them (and ignores them when it is not shown)
      else if (
        action === "explainFailure" ||
        action === "writeCommitMessage" ||
        action === "filter" ||
        action === "tickRow" ||
        action.startsWith("queue") ||
        action.startsWith("ticked") ||
        shortcutScope(action) === "repo" ||
        shortcutScope(action) === "issue" ||
        shortcutScope(action) === "pull" ||
        shortcutScope(action) === "list"
      )
        emitShortcut(action);
      else if (action === "newIssue") setIssueDialog({ open: true, key: routeKey });
      else if (action === "pickGroup")
        setGroupMenuOpen(hasRepos); // no picker until the board is set up
      else if (action === "refresh") refresh();
      else if (action === "settings") setSettingsOpen(true);
      else if (action === "actionHistory") setHistoryOpen(true);
      else if (action === "retryQueue") setOperationsOpen(true);
      else if (action === "toggleTheme") {
        // a named theme such as Dracula is light or dark by itself; switching would throw it away
        if (document.documentElement.dataset.theme)
          showToast("info", "This theme is either light or dark; pick another one in Settings, Appearance");
        else setDark(!document.documentElement.classList.contains("dark"));
      } else if (action === "nextRow") moveRow(1);
      else if (action === "previousRow") moveRow(-1);
      else if (action === "openRowOnGitHub") openRowOnGitHub();
      else if (tab) window.location.hash = lastTabHref(tab);
    },
    [routeKey, refresh, rows, openApps, queryClient, hasRepos],
  );

  // keyboard shortcuts from the settings; by default "n" creates an issue, and "/" and Cmd+K search
  const shortcuts = config?.shortcuts;
  const shortcutPage =
    route?.page === "repo" || route?.page === "issue" || route?.page === "pull" ? route.page : "board";
  useEffect(() => {
    if (!shortcuts) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const combo = comboOf(event);
      // the repo page has its own shortcuts for its tabs, which may share keys with the board's
      const action = combo ? actionFor(shortcuts, combo, shortcutPage) : null;
      // a combo with Cmd, Ctrl or Alt works anywhere; a plain key would get in the way of typing
      const modified = /^(mod|alt)\+/.test(combo ?? "");
      if (!combo || !action || (!modified && shortcutsBlocked(event.target))) return;
      if (action === "repoFilter") {
        if (emitShortcut(action)) event.preventDefault();
        return;
      }
      event.preventDefault();
      // a held key moves through rows, but does not go through pull requests or mark file after file
      if (event.repeat && ["pull", "list"].includes(shortcutScope(action))) return;
      runShortcut(action);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcutPage, shortcuts, runShortcut]);

  const routeRowForPalette = rows.find((row) => row.key === routeKey) ?? null;
  const routePull = route?.page === "pull" ? route.number : null;
  // the tabs that search pull requests or issues, on the board and on a repo page
  const activeTab = route ? (route.page === "repo" ? route.tab : undefined) : tab;
  const listTab = activeTab === "pulls" || activeTab === "issues" ? activeTab : undefined;
  const paletteContext = useMemo<PaletteContext>(
    () => ({ current: routeRowForPalette, onRepoPage: route?.page === "repo", pull: routePull, listTab, readOnly }),
    [routeRowForPalette, route?.page, routePull, listTab, readOnly],
  );

  if (!snapshot || !config) {
    return <AppLoading label="Loading board" />;
  }

  // pins the user just removed disappear at once, before the server confirms
  const pinIds = new Set(config.pins.map((pin) => pin.id));
  const pins = snapshot.pins.filter(
    (state) => pinIds.has(state.pin.id) && (!group || inGroup(group, remoteKey(snapshot.remote, state.pin.slug))),
  );
  // a pin of a repo renamed on GitHub since also counts under the new name, which its run pages use
  const pinnedIds = new Set(
    config.pins.flatMap(({ id, slug, workflowId, branch }) => {
      const current = snapshot.remote[remoteKey(snapshot.remote, slug)]?.slug ?? slug;
      return [id, pinId(current, workflowId, branch)];
    }),
  );
  const routeRow = rows.find((row) => row.key === routeKey) ?? null;
  const resumeDraft = (destination: DraftDestination, field: string) => {
    setDraftsOpen(false);
    if (destination.kind === "new-issue") setIssueDialog({ open: true, key: null });
    else if (destination.kind === "commit-many") setCommitMany({ draft: { path: destination.path } });
    else if (destination.kind === "new-pull") openOverlay(destination.href);
    else if (window.location.hash !== destination.href) navigate(destination.href);
    setDraftResume({
      href: window.location.hash,
      field,
      branch: destination.kind === "new-pull" ? destination.branch : undefined,
      releaseReportVersion: destination.kind === "release" ? destination.reportVersion : undefined,
    });
  };
  const signedIn = Boolean(snapshot.viewer);
  const counts: Partial<Record<Tab, number>> = {
    attention: queue.filter(
      (item) => isWaiting(item, snapshot.inboxSeen) && !isPutAway(item, snapshot.queueMarks ?? {}, now),
    ).length,
    local: attention.localWork.length,
    reviews: attention.reviewRequested.length,
    issues: scopeIssues(attention.issues, "assigned", snapshot.viewer).length,
    repos: grouped.length,
    pins: pins.length,
  };
  // the release train shows a count only while a release run waits for the user
  const waiting = waitingForYou(snapshot.releaseRun ?? null).length;
  if (waiting > 0) counts.releases = waiting;
  const addPin = (pin: Pin) => {
    if (!pinnedIds.has(pin.id)) saveConfig({ ...config, pins: [...config.pins, pin] });
  };
  const unconfigured = config.roots.length + config.repos.length + config.remoteOnly.length === 0;
  // folders to scan are set, the first scan is done, and they hold nothing: say why, not an empty board
  const nothingFound = config.roots.length > 0 && rows.length === 0 && snapshot.localAt !== null;
  const showBoardNavigation = !unconfigured && !nothingFound;
  const searchKeys = config.shortcuts.search;
  // the key shown in the search box: a plain key such as "/" reads shorter than Cmd K
  const searchKey = searchKeys.find((combo) => !combo.includes("+")) ?? searchKeys[0];
  const onGitHub = rows.filter((row) => row.remote && !row.remote.error);
  // the same repos the server's bulk actions cover: every clone with a remote that is not hidden,
  // of the group when one is picked
  const bulkCount = snapshot.local.filter(
    (repo) => repo.origin && !hidden.has(localKey(repo)) && (!group || inGroup(group, localKey(repo))),
  ).length;
  // prune of a group: one path per clone, as the repo page sends; null is every clone not hidden
  const prunePaths = group ? grouped.flatMap((row) => (row.local ? clonePaths(row.local) : [])) : null;
  const editGroups = () => {
    setSettingsCategory("groups");
    setSettingsOpen(true);
  };
  const pickGroupKeys = config.shortcuts.pickGroup;

  return (
    <div
      className={cn(
        "grid min-h-dvh grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_1fr_auto] [--board-header-height:7rem] sm:[--board-header-height:3.75rem]",
        showBoardNavigation &&
          "pb-(--board-nav-height) [--board-nav-height:calc(3.5rem+env(safe-area-inset-bottom))] lg:[--board-nav-height:0px]",
      )}
    >
      <header ref={measureHeader} className="sticky top-0 z-30 col-span-2 row-start-1 border-b bg-card">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-3 sm:min-h-[calc(3.75rem-1px)] sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:px-4 lg:gap-x-6 lg:px-6">
          <div className="flex min-w-0 items-center gap-2 py-1 sm:gap-3">
            <a
              href={withQuery("#/", { group: group?.name })}
              className="flex min-h-11 shrink-0 items-center gap-2 rounded-md text-lg leading-none font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-ring"
            >
              <img
                src={dark ? "/favicon.svg" : "/favicon-light.svg"}
                alt=""
                width={30}
                height={30}
                className="size-7"
              />
              {APP_NAME}
            </a>
            {!unconfigured && (
              <div className="min-w-0 border-s ps-2 sm:ps-3">
                <GroupPicker
                  groups={config.groups}
                  current={group}
                  counts={groupCounts}
                  total={shown.length}
                  open={groupMenuOpen}
                  shortcut={shortcutHint(pickGroupKeys)}
                  onOpenChange={setGroupMenuOpen}
                  onPick={(name) => navigate(groupHref(name))}
                  onEdit={editGroups}
                />
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="mx-auto flex h-11 w-11 min-w-0 max-w-md items-center justify-center gap-2 rounded-lg border border-input bg-background text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:h-9 sm:w-full sm:justify-start sm:px-3"
            aria-label="Search"
            title={`Search${searchKeys.length > 0 ? ` (${searchKeys.map(formatCombo).join(" or ")})` : ""}`}
          >
            <Search aria-hidden className="size-4 shrink-0" />
            <span className="hidden truncate sm:inline">
              Search<span className="hidden lg:inline"> repositories, pull requests, issues</span>
            </span>
            {searchKey && (
              <kbd className="ml-auto hidden shrink-0 rounded border px-1.5 font-sans text-xs md:inline">
                {formatCombo(searchKey)}
              </kbd>
            )}
          </button>
          <div className="flex min-w-0 flex-wrap items-center justify-between max-sm:col-span-2 max-sm:border-t max-sm:py-0.5 max-sm:[&_button]:size-11 sm:justify-end sm:gap-0.5 sm:[&_button]:size-8">
            <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground max-sm:shrink-0 max-sm:gap-1">
              {!connected && (
                <span className="flex items-center gap-1 text-warn" title="Reconnecting">
                  <WifiOff aria-hidden className="size-3.5" />
                  <span className="sr-only sm:not-sr-only">reconnecting</span>
                </span>
              )}
              <span className="hidden truncate 2xl:inline" title="Time since the last successful update">
                GitHub {ago(snapshot.remoteAt, now)}, local {ago(snapshot.localAt, now)}
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                className="sm:-ml-1"
                aria-label="Refresh now"
                title="Refresh now"
                disabled={refreshing}
                onClick={refresh}
              >
                <RefreshCw className={cn(refreshing && "motion-safe:animate-spin")} />
              </Button>
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New issue"
              title={`New issue${shortcutHint(config.shortcuts.newIssue)}`}
              disabled={onGitHub.length === 0}
              onClick={() => setIssueDialog({ open: true, key: routeKey })}
            >
              <CirclePlus />
            </Button>
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="relative"
                  aria-label={
                    retryCount > 0 ? `Repository actions, ${retryCount} waiting to retry` : "Repository actions"
                  }
                  title="Repository actions, drafts and history"
                >
                  <FolderSync />
                  {retryCount > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-foreground px-1 text-[11px] leading-4 font-medium tabular-nums text-background">
                      {retryCount}
                    </span>
                  )}
                </Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content align="end" sideOffset={4} className={MENU}>
                  <DropdownMenu.Label className="px-2 py-1 text-xs text-muted-foreground">
                    {group ? `Repositories of ${group.name}` : "All repositories"}
                  </DropdownMenu.Label>
                  <DropdownMenu.Item className={MENU_ITEM} disabled={bulkCount === 0} onSelect={() => setBulk("fetch")}>
                    <CloudDownload className="size-4" /> Fetch
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={MENU_ITEM} disabled={bulkCount === 0} onSelect={() => setBulk("pull")}>
                    <ArrowDownToLine className="size-4" /> Pull
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className={MENU_ITEM}
                    disabled={bulkCount === 0 || prunePaths?.length === 0}
                    onSelect={() => setPruning(true)}
                  >
                    <GitBranchMinus className="size-4" /> Prune worktrees and branches
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="-mx-1 my-1 h-px bg-border" />
                  <DropdownMenu.Item className={MENU_ITEM} onSelect={() => setOperationsOpen(true)}>
                    <ListRestart className="size-4" /> Operations
                    {retryCount > 0 && (
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {retryCount} waiting to retry
                      </span>
                    )}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={MENU_ITEM} onSelect={() => setHistoryOpen(true)}>
                    <History className="size-4" /> Action history
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={MENU_ITEM} onSelect={() => setDraftsOpen(true)}>
                    <FilePenLine className="size-4" /> Drafts
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {limit && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={limitText}
                title={limitText}
                onClick={() => {
                  setSettingsCategory("maintenance");
                  setSettingsOpen(true);
                }}
              >
                <Gauge className="text-warn" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative"
              aria-label={alerts.length > 0 ? `Alerts, ${alerts.length} new` : "Alerts"}
              title="Alerts"
              onClick={() => setAlertsOpen(true)}
            >
              <Bell />
              {alerts.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-foreground px-1 text-[11px] leading-4 font-medium tabular-nums text-background">
                  {alerts.length}
                </span>
              )}
            </Button>
            {local && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Remote access"
                title="Remote access"
                onClick={() => setRemoteOpen(true)}
              >
                <Smartphone />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Settings"
              title="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings />
            </Button>
          </div>
        </div>
      </header>

      <BoardSlugs value={boardSlugs}>
        {showBoardNavigation && (
          <BoardNavigation
            current={route ? null : tab}
            counts={counts}
            shortcuts={shortcutPage === "repo" ? undefined : shortcuts}
          />
        )}
        <main className="col-start-2 row-start-2 mx-auto w-full min-w-0 max-w-(--page-width) space-y-6 px-4 pt-4 pb-6 sm:px-6 lg:px-8 lg:pt-5 lg:pb-8">
          {readOnly && (
            <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 p-3 text-sm">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" />
              <span>
                Read-only: this connection is not encrypted, so nothing can be changed from here. Connect through
                Tailscale to commit, push, merge or comment.
              </span>
            </p>
          )}
          {snapshot.githubError && (
            <p className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 p-3 text-sm">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" />
              <span>
                GitHub data is not updating: {snapshot.githubError}
                {snapshot.remoteAt && ` Showing data from ${ago(snapshot.remoteAt, now)} ago.`}
              </span>
            </p>
          )}

          {route ? (
            <Suspense fallback={<DetailLoading route={route} />}>
              {route.page === "pull" ? (
                <PullPage
                  key={`${addressKey}#${route.number}`}
                  slug={route.slug}
                  number={route.number}
                  local={rows.find((row) => row.key === routeKey)?.local ?? null}
                  now={now}
                  resumeDraft={activeDraft}
                  initialTab={route.tab}
                  readOnly={readOnly}
                />
              ) : route.page === "issue" ? (
                <IssuePage
                  key={`${addressKey}#${route.number}`}
                  slug={route.slug}
                  number={route.number}
                  now={now}
                  row={rows.find((row) => row.key === routeKey) ?? null}
                />
              ) : route.page === "run" ? (
                <RunPage
                  key={`${addressKey}#${route.runId}:${route.failure ?? ""}`}
                  slug={route.slug}
                  runId={route.runId}
                  failure={route.failure}
                  readOnly={readOnly}
                  now={now}
                  row={rows.find((row) => row.key === routeKey) ?? null}
                />
              ) : (
                <RepoPage
                  key={route.key}
                  repoKey={routeKey ?? route.key}
                  params={route}
                  row={routeRow}
                  snapshot={snapshot}
                  connected={connected}
                  readOnly={readOnly}
                  hidden={routeRow !== null && hidden.has(routeRow.key)}
                  now={now}
                  signedIn={signedIn}
                  onToggleHidden={() => {
                    if (!routeRow) return;
                    const next = hidden.has(routeRow.key)
                      ? config.hidden.filter((key) => key !== routeRow.key)
                      : [...config.hidden, routeRow.key];
                    saveConfig({ ...config, hidden: next });
                  }}
                  onPin={() => setPinDialog({ open: true, key: routeKey })}
                  onRunWorkflow={readOnly ? undefined : (slug) => setWorkflowDispatch({ slug })}
                  onNewIssue={() => setIssueDialog({ open: true, key: routeKey })}
                  resumePullBranch={activeDraft?.branch}
                  resumeReleaseVersion={activeDraft?.releaseReportVersion}
                  groups={config.groups}
                  onSaveGroups={(next) => saveConfig({ ...config, groups: next })}
                  onEditGroups={editGroups}
                  pinnedIds={pinnedIds}
                  onPinRun={addPin}
                />
              )}
            </Suspense>
          ) : unconfigured ? (
            <SetupPanel
              local={local}
              readOnly={readOnly}
              onAddFolders={(paths) => saveConfig({ ...config, roots: [...config.roots, ...paths] })}
              onChoose={() => setSettingsOpen(true)}
            />
          ) : nothingFound ? (
            <NothingFoundPanel readOnly={readOnly} onChoose={() => setSettingsOpen(true)} />
          ) : (
            <>
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b pb-4 sm:pb-5">
                <h1 className="text-2xl leading-tight font-semibold tracking-tight sm:text-3xl">{TAB_LABEL[tab]}</h1>
                <p className="flex flex-wrap gap-x-3 text-sm text-muted-foreground">
                  <span>
                    {group ? `${grouped.length} of ${shown.length}` : shown.length}{" "}
                    {shown.length === 1 ? "repository" : "repositories"}
                  </span>
                  {snapshot.viewer && <span>Signed in as {snapshot.viewer}</span>}
                </p>
              </div>
              {groupName && !group && (
                <Notice>
                  There is no repository group named "{groupName}", so every repository is shown.
                  <Button variant="outline" size="xs" onClick={() => navigate(groupHref(undefined))}>
                    Show all
                  </Button>
                  <Button variant="ghost" size="xs" onClick={editGroups}>
                    Edit groups
                  </Button>
                </Notice>
              )}
              {group && grouped.length === 0 && (
                <Notice>
                  The group {group.name} holds no repository shown on the board.
                  <Button variant="outline" size="xs" onClick={editGroups}>
                    Edit groups
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => navigate(groupHref(undefined))}>
                    Show all
                  </Button>
                </Notice>
              )}
              {tab === "attention" && (
                <div className="space-y-6">
                  <Segmented
                    label="Needs attention view"
                    value={attentionView}
                    options={[
                      { value: "inbox", label: "Inbox" },
                      { value: "pull-queue", label: "PR queue" },
                      { value: "health-queue", label: "Health queue" },
                      { value: "ci-failures", label: "CI failures" },
                    ]}
                    onChange={(view) => setHashQuery({ view: view === "inbox" ? undefined : view })}
                  />
                  {attentionView === "pull-queue" ? (
                    <PullQueueTab rows={grouped} now={now} />
                  ) : attentionView === "health-queue" ? (
                    <HealthRepairQueue rows={grouped} readOnly={readOnly} />
                  ) : attentionView === "ci-failures" ? (
                    <CiFailures rows={grouped} pins={pins} viewer={snapshot.viewer} remoteAt={snapshot.remoteAt} />
                  ) : (
                    <>
                      <AttentionTab
                        queue={queue}
                        rows={grouped}
                        seen={snapshot.inboxSeen}
                        marks={snapshot.queueMarks ?? {}}
                        inboxError={snapshot.inboxError}
                        leftOut={snapshot.inboxLeftOut}
                        now={now}
                      />
                      <ForgottenWork now={now} group={group} />
                    </>
                  )}
                </div>
              )}
              {tab === "local" && <LocalTab rows={attention.localWork} onCommitMany={() => setCommitMany({})} />}
              {tab === "reviews" && <ReviewsTab reviews={attention.reviewRequested} now={now} signedIn={signedIn} />}
              {tab === "pulls" && <PullsTab rows={grouped} now={now} signedIn={signedIn} />}
              {tab === "deps" && <DepsTab rows={grouped} now={now} signedIn={signedIn} />}
              {tab === "issues" && <IssuesTab rows={grouped} now={now} signedIn={signedIn} />}
              {(tab === "activity" || tab === "releases") && (
                <Suspense fallback={tab === "activity" ? <ActivityLoading /> : <ReleaseLoading />}>
                  {tab === "activity" ? (
                    <ActivityTab key={group?.name} group={group} remote={snapshot.remote} />
                  ) : (
                    <ReleasesTab now={now} rows={rows} group={group} />
                  )}
                </Suspense>
              )}
              {tab === "repos" && (
                <section aria-label="Repository list" className="space-y-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <FilterBox value={filter} onChange={(q) => setHashQuery({ q })} label="Filter repositories" />
                    {hidden.size > 0 && (
                      <Button
                        type="button"
                        size="control"
                        variant="toggle"
                        aria-pressed={showHidden}
                        onClick={() => setHashQuery({ hidden: showHidden ? undefined : "1" })}
                      >
                        <Eye aria-hidden />
                        Show {hidden.size} hidden
                      </Button>
                    )}
                    {!group && config.groups.length > 0 && (
                      <Segmented
                        className="ml-auto"
                        label="Sections"
                        value={reposQuery.get("by") === "group" ? "group" : "owner"}
                        options={[
                          { value: "owner", label: "By owner" },
                          { value: "group", label: "By group" },
                        ]}
                        // sections show when sorted by name, so picking them sorts by name again
                        onChange={(by) =>
                          setHashQuery({ by: by === "group" ? "group" : undefined, sort: undefined, dir: undefined })
                        }
                      />
                    )}
                  </div>
                  <RepoTable rows={tableRows} hidden={hidden} groups={group ? NO_GROUPS : config.groups} />
                </section>
              )}
              {tab === "pins" && (
                <PinsTab
                  pins={pins}
                  now={now}
                  onAdd={() => setPinDialog({ open: true, key: null })}
                  onRemove={(id) => saveConfig({ ...config, pins: config.pins.filter((pin) => pin.id !== id) })}
                  onRunWorkflow={readOnly ? undefined : (pin) => setWorkflowDispatch(pin)}
                />
              )}
            </>
          )}
        </main>
      </BoardSlugs>

      <footer
        className={cn(
          "col-span-2 row-start-3 border-t text-xs text-muted-foreground",
          showBoardNavigation && "lg:col-span-1 lg:col-start-2",
        )}
      >
        <div className="mx-auto flex max-w-(--page-width) flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 sm:px-6 lg:px-8">
          <span>
            {APP_NAME} {__APP_VERSION__}
          </span>
          <button type="button" onClick={() => setTourOpen(true)} className="hover:text-foreground hover:underline">
            Welcome tour
          </button>
          {WHATS_NEW.length > 0 && (
            <button type="button" onClick={() => setWhatsNew([])} className="hover:text-foreground hover:underline">
              What's new
            </button>
          )}
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="hover:text-foreground hover:underline">
            Source on GitHub
          </a>
          <a
            href={`${REPO_URL}/issues`}
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground hover:underline"
          >
            Report a problem
          </a>
          <a
            href={`${REPO_URL}/blob/main/LICENSE`}
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground hover:underline"
          >
            MIT License
          </a>
          <span className="sm:ml-auto">Made by Lukasz Migas</span>
        </div>
      </footer>

      <CommandPalette
        open={paletteOpen}
        rows={showHidden ? rows : shown}
        context={paletteContext}
        shortcuts={config.shortcuts}
        apps={openApps}
        onClose={() => setPaletteOpen(false)}
        onDialog={(id) => {
          if (id === "tour") setTourOpen(true);
          else if (id === "groups") editGroups();
          else if (id === "drafts") setDraftsOpen(true);
          else if (id === "run-workflow") {
            const repo = routeRowForPalette?.remote;
            setWorkflowDispatch(repo && !repo.isArchived ? { slug: repo.slug } : {});
          } else setWhatsNew([]);
        }}
        onShortcut={runShortcut}
        onBulk={setBulk}
        groups={config.groups}
        currentGroup={group?.name ?? null}
        onGroup={(name) => navigate(groupHref(name ?? undefined))}
      />
      {settingsLoaded && (
        <Suspense fallback={<DialogLoading />}>
          <SettingsDialog
            open={settingsOpen}
            config={config}
            rows={rows}
            initialCategory={settingsCategory}
            onClose={() => {
              setSettingsOpen(false);
              setSettingsCategory(undefined);
            }}
            onSave={saveConfig}
          />
        </Suspense>
      )}
      <PinDialog
        open={pinDialog.open}
        rows={onGitHub}
        initialKey={pinDialog.key}
        onClose={() => setPinDialog((state) => ({ ...state, open: false }))}
        onPin={(pin) => addPin({ ...pin, id: pinId(pin.slug, pin.workflowId, pin.branch) })}
      />
      {workflowDispatch && !readOnly && (
        <Suspense fallback={<DialogLoading />}>
          <WorkflowDispatchDialog
            open
            initial={workflowDispatch}
            rows={onGitHub.filter((row) => !row.remote?.isArchived)}
            onClose={() => setWorkflowDispatch(null)}
          />
        </Suspense>
      )}
      {issueLoaded && (
        <Suspense fallback={<DialogLoading />}>
          <IssueDialog
            open={issueDialog.open}
            rows={onGitHub}
            initialKey={issueDialog.key}
            onClose={() => {
              setIssueDialog((state) => ({ ...state, open: false }));
              setDraftResume(null);
            }}
          />
        </Suspense>
      )}
      <BulkDialog action={bulk} group={group?.name ?? null} onClose={() => setBulk(null)} />
      {/* no paths would mean every clone, so a group without clones never opens it */}
      {pruning && prunePaths?.length !== 0 && <PruneDialog paths={prunePaths} onClose={() => setPruning(false)} />}
      {commitMany && (
        <Suspense fallback={null}>
          <MultiCommitDialog
            open
            rows={commitMany.draft ? (commitMany.draft.path === null ? shown : rows) : grouped}
            resumePath={commitMany.draft?.path ?? undefined}
            onClose={() => {
              setCommitMany(null);
              setDraftResume(null);
            }}
          />
        </Suspense>
      )}
      {draftsOpen && (
        <DraftsDialog
          open
          rows={rows}
          snapshot={snapshot}
          now={now}
          onClose={() => setDraftsOpen(false)}
          onResume={resumeDraft}
        />
      )}
      {historyLoaded && (
        <Suspense fallback={<DialogLoading />}>
          <ActionHistoryDialog
            open={historyOpen}
            failedOnly={historyFailed}
            onClose={() => {
              setHistoryOpen(false);
              setHistoryFailed(0);
            }}
          />
        </Suspense>
      )}
      {operationsLoaded && (
        <Suspense fallback={<DialogLoading />}>
          <OperationsDialog
            open={operationsOpen}
            retries={retries}
            onHistory={() => {
              setOperationsOpen(false);
              setHistoryOpen(true);
            }}
            onClose={() => setOperationsOpen(false)}
          />
        </Suspense>
      )}
      <AlertsDialog
        open={alertsOpen}
        alerts={alerts}
        notify={notify}
        onNotify={setNotify}
        issueAlertPreferences={issueAlertPreferences}
        onIssueAlert={setIssueAlert}
        commitAlerts={commitAlertsOn}
        onCommitAlerts={setCommitAlerts}
        issueNotificationsError={snapshot.issueNotificationsError}
        onClear={clear}
        onClose={() => setAlertsOpen(false)}
      />
      <OnboardingDialog
        open={tourOpen}
        dark={dark}
        onClose={() => {
          setTourOpen(false);
          markWhatsNewSeen();
        }}
      />
      <WhatsNewDialog
        open={whatsNew !== null}
        releases={WHATS_NEW}
        fresh={whatsNew ?? []}
        dark={dark}
        onClose={() => {
          setWhatsNew(null);
          markWhatsNewSeen();
        }}
      />
      {local && remoteLoaded && (
        <Suspense fallback={<DialogLoading />}>
          <RemoteDialog open={remoteOpen} now={now} onClose={() => setRemoteOpen(false)} />
        </Suspense>
      )}
      <Toaster onHistory={showFailedHistory} />
      <AlertToasts toasts={alertToasts} onDismiss={dismissAlertToast} />
    </div>
  );
}
