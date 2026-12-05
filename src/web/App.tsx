import {
  ArrowDownToLine,
  Bell,
  CirclePlus,
  CloudDownload,
  RefreshCw,
  Search,
  Settings,
  Smartphone,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { buildAttention, buildRows, localKey, pinId } from "../shared/board.ts";
import { APP_NAME } from "../shared/types.ts";
import { useAlerts } from "./alerts.ts";
import { ago, useConfig, useNow, useRefresh, useSaveConfig, useSession, useSnapshot } from "./api.ts";
import { AlertsDialog } from "./components/AlertsDialog.tsx";
import { AttentionPanel } from "./components/AttentionPanel.tsx";
import { BulkDialog } from "./components/BulkDialog.tsx";
import { IssueDialog } from "./components/IssueDialog.tsx";
import { PairPage } from "./components/PairPage.tsx";
import { PinDialog } from "./components/PinDialog.tsx";
import { PinStrip } from "./components/PinStrip.tsx";
import { RemoteDialog } from "./components/RemoteDialog.tsx";
import { RepoSheet } from "./components/RepoSheet.tsx";
import { RepoTable } from "./components/RepoTable.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { pairCode, useRoute } from "./route.ts";

/** Loaded on first use: the diff viewer it brings is far heavier than the rest of the app. */
const PullPage = lazy(() => import("./components/PullPage.tsx").then((module) => ({ default: module.PullPage })));
const RunPage = lazy(() => import("./components/RunPage.tsx").then((module) => ({ default: module.RunPage })));

/** True while the user is typing somewhere or a dialog is open, when single-key shortcuts must stay quiet. */
function shortcutsBlocked(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"]')) return true;
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/** The board for this machine and for paired devices; anything else gets the pairing screen. */
export function App() {
  const session = useSession();
  if (!session) return <p className="p-8 text-sm text-muted-foreground">Loading</p>;
  if (!session.local && !session.paired) return <PairPage code={pairCode(window.location.hash)} />;
  return <Board local={session.local} />;
}

function Board({
  local,
}: {
  /** The browser runs on the server's machine, where remote access is managed. */
  local: boolean;
}) {
  const { snapshot, connected } = useSnapshot();
  const config = useConfig();
  const saveConfig = useSaveConfig();
  const { refresh, refreshing } = useRefresh();
  const now = useNow();
  const route = useRoute();

  const [openKey, setOpenKey] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pinDialog, setPinDialog] = useState<{ open: boolean; key: string | null }>({ open: false, key: null });
  const [issueDialog, setIssueDialog] = useState<{ open: boolean; key: string | null }>({ open: false, key: null });
  const [bulk, setBulk] = useState<"fetch" | "pull" | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);

  const rows = useMemo(() => (snapshot ? buildRows(snapshot) : []), [snapshot]);
  const hidden = useMemo(() => new Set(config?.hidden ?? []), [config]);
  const shown = useMemo(() => rows.filter((row) => !hidden.has(row.key)), [rows, hidden]);
  const attention = useMemo(() => buildAttention(shown, snapshot?.viewer ?? null), [shown, snapshot?.viewer]);
  const tableRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (showHidden ? rows : shown).filter(
      (row) => !needle || `${row.owner}/${row.name}`.toLowerCase().includes(needle),
    );
  }, [rows, shown, showHidden, filter]);

  const { alerts, clear, notify, setNotify } = useAlerts({
    pins: snapshot?.pinsAt ? snapshot.pins : null,
    reviews: snapshot?.remoteAt && snapshot.viewer ? attention.reviewRequested : null,
  });

  const routeKey = route?.slug.toLowerCase() ?? null;

  const routeId = route ? (route.page === "pull" ? route.number : route.runId) : null;

  // a page starts at its top, without the repo sheet that led to it
  useEffect(() => {
    if (!routeKey) return;
    setOpenKey(null);
    window.scrollTo(0, 0);
  }, [routeKey, route?.page, routeId]);

  // "c" creates an issue, as on github.com
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (shortcutsBlocked(event.target)) return;
      event.preventDefault();
      setIssueDialog({ open: true, key: routeKey });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [routeKey]);

  if (!snapshot || !config) {
    return <p className="p-8 text-sm text-muted-foreground">Loading</p>;
  }

  // pins the user just removed disappear at once, before the server confirms
  const pinIds = new Set(config.pins.map((pin) => pin.id));
  const pins = snapshot.pins.filter((state) => pinIds.has(state.pin.id));
  const openRow = rows.find((row) => row.key === openKey) ?? null;
  const unconfigured = config.roots.length + config.repos.length + config.remoteOnly.length === 0;
  const onGitHub = rows.filter((row) => row.remote && !row.remote.error);
  // the same repos the server's bulk actions cover: every clone with a remote that is not hidden
  const bulkCount = snapshot.local.filter((repo) => repo.origin && !hidden.has(localKey(repo))).length;

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-10 border-b bg-background/85 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-2">
          <h1 className="text-sm font-semibold tracking-tight">
            <a href="#/">{APP_NAME}</a>
          </h1>
          <span className="hidden truncate text-xs text-muted-foreground sm:inline">
            {shown.length} repositories
            {snapshot.viewer && `, signed in as ${snapshot.viewer}`}
          </span>
          <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            {!connected && (
              <span className="flex items-center gap-1 text-amber-500">
                <WifiOff className="size-3.5" /> reconnecting
              </span>
            )}
            <span className="hidden sm:inline" title="Time since the last successful update">
              GitHub {ago(snapshot.remoteAt, now)}, local {ago(snapshot.localAt, now)}
            </span>
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="New issue"
            title="New issue (c)"
            disabled={onGitHub.length === 0}
            onClick={() => setIssueDialog({ open: true, key: routeKey })}
          >
            <CirclePlus />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Fetch all repositories"
            title="Fetch all repositories"
            disabled={bulkCount === 0}
            onClick={() => setBulk("fetch")}
          >
            <CloudDownload />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Pull all repositories"
            title="Pull all repositories"
            disabled={bulkCount === 0}
            onClick={() => setBulk("pull")}
          >
            <ArrowDownToLine />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Refresh now" title="Refresh now" disabled={refreshing} onClick={refresh}>
            <RefreshCw className={cn(refreshing && "animate-spin")} />
          </Button>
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
              <span className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-red-500 px-1 text-[10px] leading-4 tabular-nums text-white">
                {alerts.length}
              </span>
            )}
          </Button>
          {local && (
            <Button variant="ghost" size="icon-sm" aria-label="Remote access" title="Remote access" onClick={() => setRemoteOpen(true)}>
              <Smartphone />
            </Button>
          )}
          <Button variant="ghost" size="icon-sm" aria-label="Settings" title="Settings" onClick={() => setSettingsOpen(true)}>
            <Settings />
          </Button>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-8 px-4 py-6">
        {snapshot.githubError && (
          <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
            <span>
              GitHub data is not updating: {snapshot.githubError}
              {snapshot.remoteAt && ` Showing data from ${ago(snapshot.remoteAt, now)} ago.`}
            </span>
          </p>
        )}

        {route ? (
          <Suspense fallback={<p className="text-sm text-muted-foreground">Loading</p>}>
            {route.page === "pull" ? (
              <PullPage
                key={`${routeKey}#${route.number}`}
                slug={route.slug}
                number={route.number}
                clonePath={rows.find((row) => row.key === routeKey)?.local?.path ?? null}
                now={now}
              />
            ) : (
              <RunPage key={`${routeKey}#${route.runId}`} slug={route.slug} runId={route.runId} now={now} />
            )}
          </Suspense>
        ) : unconfigured ? (
          <section className="mx-auto max-w-md space-y-3 rounded-lg border bg-card p-6 text-center">
            <h2 className="font-medium">Add your repositories</h2>
            <p className="text-sm text-muted-foreground">
              Point {APP_NAME} at a folder of clones, or add repositories one by one.
            </p>
            <Button onClick={() => setSettingsOpen(true)}>Choose repositories</Button>
          </section>
        ) : (
          <>
            <PinStrip
              pins={pins}
              now={now}
              onAdd={() => setPinDialog({ open: true, key: null })}
              onRemove={(id) => saveConfig({ ...config, pins: config.pins.filter((pin) => pin.id !== id) })}
            />

            <AttentionPanel attention={attention} now={now} onOpenRepo={setOpenKey} />

            <section aria-labelledby="repos-heading">
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                <h2 id="repos-heading" className="text-sm font-medium text-muted-foreground">
                  Repositories
                </h2>
                <div className="relative ml-auto w-full sm:w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Filter repositories"
                    aria-label="Filter repositories"
                    className="pl-8"
                  />
                </div>
                {hidden.size > 0 && (
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={showHidden}
                      onChange={(event) => setShowHidden(event.target.checked)}
                    />
                    Show {hidden.size} hidden
                  </label>
                )}
              </div>
              <RepoTable rows={tableRows} hidden={hidden} now={now} onOpenRepo={setOpenKey} />
            </section>
          </>
        )}
      </main>

      <RepoSheet
        row={openRow}
        hidden={openRow !== null && hidden.has(openRow.key)}
        now={now}
        onClose={() => setOpenKey(null)}
        onToggleHidden={() => {
          if (!openRow) return;
          const next = hidden.has(openRow.key)
            ? config.hidden.filter((key) => key !== openRow.key)
            : [...config.hidden, openRow.key];
          saveConfig({ ...config, hidden: next });
        }}
        onPin={() => setPinDialog({ open: true, key: openKey })}
        onNewIssue={() => setIssueDialog({ open: true, key: openKey })}
      />
      <SettingsDialog open={settingsOpen} config={config} onClose={() => setSettingsOpen(false)} onSave={saveConfig} />
      <PinDialog
        open={pinDialog.open}
        rows={onGitHub}
        initialKey={pinDialog.key}
        onClose={() => setPinDialog((state) => ({ ...state, open: false }))}
        onPin={(pin) => {
          const id = pinId(pin.slug, pin.workflowId, pin.branch);
          if (!config.pins.some((existing) => existing.id === id)) {
            saveConfig({ ...config, pins: [...config.pins, { ...pin, id }] });
          }
        }}
      />
      <IssueDialog
        open={issueDialog.open}
        rows={onGitHub}
        initialKey={issueDialog.key}
        onClose={() => setIssueDialog((state) => ({ ...state, open: false }))}
      />
      <BulkDialog action={bulk} count={bulkCount} onClose={() => setBulk(null)} />
      <AlertsDialog
        open={alertsOpen}
        alerts={alerts}
        notify={notify}
        onNotify={setNotify}
        onClear={clear}
        onClose={() => setAlertsOpen(false)}
      />
      {local && <RemoteDialog open={remoteOpen} now={now} onClose={() => setRemoteOpen(false)} />}
    </div>
  );
}
