/** The board's persistent desktop sidebar and phone navigation. */

import {
  Activity,
  CircleAlert,
  CircleDot,
  Ellipsis,
  Eye,
  FolderGit2,
  GitCommitHorizontal,
  GitPullRequest,
  type LucideIcon,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  TrainFront,
} from "lucide-react";
import { DropdownMenu, Tooltip } from "radix-ui";
import { Fragment, type MouseEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ShortcutAction, Shortcuts } from "../../shared/types.ts";
import { lastTabHref, TAB_LABEL, TABS, type Tab } from "../route.ts";
import { formatCombo } from "../shortcuts.ts";

const TAB_ICON: Record<Tab, LucideIcon> = {
  attention: CircleAlert,
  local: GitCommitHorizontal,
  reviews: Eye,
  pulls: GitPullRequest,
  deps: Package,
  issues: CircleDot,
  repos: FolderGit2,
  pins: Pin,
  activity: Activity,
  releases: TrainFront,
};

/** The shortcut action that opens each board destination. */
export const TAB_SHORTCUT = {
  attention: "goAttention",
  local: "goLocal",
  reviews: "goReviews",
  pulls: "goPulls",
  deps: "goDeps",
  issues: "goIssues",
  repos: "goRepos",
  pins: "goPins",
  activity: "goActivity",
  releases: "goReleases",
} as const satisfies Record<Tab, ShortcutAction>;

const PHONE_LINKS = {
  attention: "Attention",
  pulls: "PRs",
  issues: "Issues",
  repos: "Repos",
} as const satisfies Partial<Record<Tab, string>>;
const PHONE_TABS = TABS.filter((tab): tab is keyof typeof PHONE_LINKS => Object.hasOwn(PHONE_LINKS, tab));
const MORE_TABS = TABS.filter((tab) => !Object.hasOwn(PHONE_LINKS, tab));
const COLLAPSED_KEY = "redpaw-board-sidebar-collapsed";
const SECTION_START: Partial<Record<Tab, string>> = { pulls: "Browse", pins: "Monitor" };

const LINK =
  "rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-[active=true]:bg-accent data-[active=true]:font-semibold data-[active=true]:text-accent-foreground";
const PHONE_LINK = cn(
  LINK,
  "flex min-w-0 flex-col items-center justify-center gap-1 border-b-2 border-b-transparent pt-0.5 text-[0.6875rem] leading-none data-[active=true]:border-b-current",
);

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function hasPendingWork(tab: Tab, count: number | undefined): count is number {
  return count !== undefined && count > 0 && tab !== "repos" && tab !== "pins";
}

function describeCount(count: number | undefined): string | undefined {
  return count === undefined ? undefined : `${count} ${count === 1 ? "item" : "items"}`;
}

function WorkBadge({ count, className }: { count: number | undefined; className: string }) {
  if (count === undefined) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[0.625rem] leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-background",
        className,
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

function scrollToDestination(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const link = event.currentTarget;
  if (link.getAttribute("aria-current") === "page") return;
  const destination = link.hash;
  // Let the link create the history entry before changing the scroll position.
  requestAnimationFrame(() => {
    if (location.hash === destination) window.scrollTo(0, 0);
  });
}

function Count({ value }: { value: number | undefined }) {
  if (!value) return null;
  return <span className="shrink-0 text-xs font-medium tabular-nums">{value}</span>;
}

/** Links to every board view from the shared layout. Detail pages have no current board link. */
export function BoardNavigation({
  current,
  counts,
  shortcuts,
}: {
  current: Tab | null;
  counts: Partial<Record<Tab, number>>;
  shortcuts?: Shortcuts;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const sidebarLinks = useRef<HTMLUListElement>(null);
  const currentLink = useRef<HTMLAnchorElement>(null);
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const toggleLabel = collapsed ? "Expand board sidebar" : "Collapse board sidebar";
  const moreCurrent = current !== null && MORE_TABS.includes(current) ? TAB_LABEL[current] : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: expanding can change the height of the rows
  useLayoutEffect(() => {
    // Keep the selected link in view when the list scrolls in a short desktop window.
    const list = sidebarLinks.current;
    const link = currentLink.current;
    if (!current || !list || !link) return;
    const reveal = () => {
      if (list.clientHeight === 0) return;
      const bounds = list.getBoundingClientRect();
      const item = link.getBoundingClientRect();
      if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
      else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [current, collapsed]);

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
    } catch {
      // The toggle still works while this board is open.
    }
  }

  return (
    <>
      <aside
        className={cn(
          "col-start-1 row-span-2 row-start-2 hidden min-w-0 border-r border-sidebar-border bg-sidebar text-sidebar-foreground motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-in-out lg:block",
          collapsed ? "w-16" : "w-60",
        )}
      >
        <nav
          aria-label="Board"
          className="sticky top-(--board-header-height) flex max-h-[calc(100dvh-var(--board-header-height))] flex-col gap-2 overflow-hidden py-3"
        >
          <div className={cn("flex shrink-0 items-center px-2.5", collapsed ? "justify-center" : "justify-between")}>
            {!collapsed && <span className="ps-2.5 text-xs font-medium">Work queue</span>}
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className="hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:border-sidebar-ring focus-visible:ring-sidebar-ring aria-expanded:bg-transparent aria-expanded:text-sidebar-foreground aria-expanded:hover:bg-sidebar-accent dark:hover:bg-sidebar-accent"
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              aria-controls="board-sidebar-links"
              title={toggleLabel}
              onClick={toggle}
            >
              <ToggleIcon aria-hidden />
            </Button>
          </div>
          <Tooltip.Provider delayDuration={250}>
            <ul ref={sidebarLinks} id="board-sidebar-links" className="min-h-0 space-y-0.5 overflow-y-auto px-2.5">
              {TABS.map((tab) => {
                const label = TAB_LABEL[tab];
                const Icon = TAB_ICON[tab];
                const count = counts[tab];
                const badgeCount = collapsed && hasPendingWork(tab, count) ? count : undefined;
                const shortcut = shortcuts?.[TAB_SHORTCUT[tab]][0];
                const active = tab === current;
                const section = SECTION_START[tab];
                const link = (
                  <a
                    ref={active ? currentLink : undefined}
                    href={lastTabHref(tab)}
                    onClick={scrollToDestination}
                    aria-current={active ? "page" : undefined}
                    aria-label={collapsed ? label : undefined}
                    aria-description={describeCount(badgeCount)}
                    title={!collapsed && shortcut ? `Press ${formatCombo(shortcut)} to open this view` : undefined}
                    data-active={active}
                    className={cn(
                      "relative flex min-h-10 items-center rounded-md border-s-2 border-s-transparent outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sidebar-ring data-[active=true]:border-s-current data-[active=true]:bg-sidebar-accent data-[active=true]:font-semibold data-[active=true]:text-sidebar-accent-foreground",
                      collapsed ? "justify-center pe-0.5" : "gap-2.5 px-2.5 py-1.5 text-sm",
                    )}
                  >
                    <Icon aria-hidden className="size-4 shrink-0" />
                    <WorkBadge count={badgeCount} className="right-px top-px ring-sidebar" />
                    {!collapsed && (
                      <>
                        <span className="min-w-0 flex-1 truncate leading-tight">{label}</span>
                        <Count value={count} />
                      </>
                    )}
                  </a>
                );
                return (
                  <Fragment key={tab}>
                    {section && (
                      <li
                        aria-hidden
                        className={cn(
                          "mx-2.5 mt-3 border-t border-sidebar-border text-xs font-medium",
                          collapsed ? "pt-1" : "pt-3 pb-1",
                        )}
                      >
                        {!collapsed && section}
                      </li>
                    )}
                    <li>
                      {collapsed ? (
                        <Tooltip.Root>
                          <Tooltip.Trigger asChild>{link}</Tooltip.Trigger>
                          <Tooltip.Portal>
                            <Tooltip.Content
                              side="right"
                              sideOffset={10}
                              className="z-40 flex items-center gap-2 rounded-md border bg-popover px-2.5 py-1.5 text-sm text-popover-foreground shadow-md"
                            >
                              {label}
                              <Count value={count} />
                              {shortcut && <kbd className="text-xs text-muted-foreground">{formatCombo(shortcut)}</kbd>}
                            </Tooltip.Content>
                          </Tooltip.Portal>
                        </Tooltip.Root>
                      ) : (
                        link
                      )}
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          </Tooltip.Provider>
        </nav>
      </aside>

      <nav
        aria-label="Board"
        className="fixed inset-x-0 bottom-0 z-20 h-(--board-nav-height) border-t bg-card pr-[max(.25rem,env(safe-area-inset-right))] pb-[env(safe-area-inset-bottom)] pl-[max(.25rem,env(safe-area-inset-left))] lg:hidden"
      >
        <ul className="grid h-full grid-cols-5 gap-0.5 py-0.5">
          {PHONE_TABS.map((tab) => {
            const Icon = TAB_ICON[tab];
            const count = counts[tab];
            const badgeCount = hasPendingWork(tab, count) ? count : undefined;
            const active = tab === current;
            return (
              <li key={tab} className="grid min-w-0">
                <a
                  href={lastTabHref(tab)}
                  onClick={scrollToDestination}
                  aria-label={TAB_LABEL[tab]}
                  aria-description={describeCount(badgeCount)}
                  aria-current={active ? "page" : undefined}
                  data-active={active}
                  className={PHONE_LINK}
                >
                  <span className="relative">
                    <Icon aria-hidden className="size-5" />
                    <WorkBadge count={badgeCount} className="-top-1 -right-2.5" />
                  </span>
                  {PHONE_LINKS[tab]}
                </a>
              </li>
            );
          })}
          <li className="grid min-w-0">
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger
                aria-label={moreCurrent ? `More board views, current view ${moreCurrent}` : "More board views"}
                data-active={moreCurrent !== null}
                className={cn(PHONE_LINK, "aria-expanded:bg-accent aria-expanded:text-accent-foreground")}
              >
                <Ellipsis aria-hidden className="size-5 shrink-0" />
                More
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  side="top"
                  align="end"
                  sideOffset={8}
                  collisionPadding={8}
                  className="z-70 max-h-(--radix-dropdown-menu-content-available-height) w-64 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg lg:hidden"
                >
                  {MORE_TABS.map((tab) => {
                    const Icon = TAB_ICON[tab];
                    const active = tab === current;
                    return (
                      <DropdownMenu.Item key={tab} asChild>
                        <a
                          href={lastTabHref(tab)}
                          onClick={scrollToDestination}
                          aria-current={active ? "page" : undefined}
                          data-active={active}
                          className={cn(
                            LINK,
                            "flex min-h-11 items-center gap-2.5 px-2.5 text-sm data-highlighted:bg-muted",
                          )}
                        >
                          <Icon aria-hidden className="size-4 shrink-0" />
                          <span className="flex-1">{TAB_LABEL[tab]}</span>
                          <Count value={counts[tab]} />
                        </a>
                      </DropdownMenu.Item>
                    );
                  })}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </li>
        </ul>
      </nav>
    </>
  );
}
