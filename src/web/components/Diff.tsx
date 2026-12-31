/**
 * The diff of one file, drawn by @pierre/diffs (syntax highlighting, unified or side-by-side), with
 * existing review threads shown under the lines they belong to.
 */

import {
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type FileDiffOptions,
  MultiFileDiff,
  PatchDiff,
  type ThemesType,
} from "@pierre/diffs/react";
import { type CSSProperties, Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef } from "react";
import type { Segment } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { hideWhitespace } from "../../shared/diff.ts";
import type { PullThread } from "../../shared/types.ts";
import { ago } from "../api.ts";
import {
  DIFF_CHANGES,
  DIFF_LAYOUT,
  DIFF_SYNTAX,
  DIFF_WHITESPACE,
  DIFF_WORDS,
  DIFF_WRAP,
  setSetting,
  useDark,
  useSetting,
} from "../theme.ts";
import { Markdown } from "./Markdown.tsx";

export type DiffStyle = "unified" | "split";

/** The diff layout picked last, on any page, and a way to pick another. */
export function useDiffStyle(): [DiffStyle, (style: DiffStyle) => void] {
  return [useSetting(DIFF_LAYOUT), (style) => setSetting(DIFF_LAYOUT, style)];
}

/** The patch as the settings show it: with whitespace-only changes as unchanged lines when hidden. */
export function useShownPatch(patch: string): string {
  const hide = useSetting(DIFF_WHITESPACE) === "hide";
  return useMemo(() => (hide ? hideWhitespace(patch) : patch), [hide, patch]);
}

/** The diff layouts, for a segmented control. */
export const DIFF_STYLE_OPTIONS: Segment<DiffStyle>[] = [
  { value: "unified", label: "Unified" },
  { value: "split", label: "Side by side" },
];

/** Sizes that match the rest of the page. */
const STYLE = { "--diffs-font-size": "12px", "--diffs-line-height": "20px" } as CSSProperties;

/** The light and dark syntax theme of each choice in the settings (shiki theme names). */
const SYNTAX_THEMES: Record<typeof DIFF_SYNTAX.fallback, ThemesType> = {
  pierre: { light: "pierre-light", dark: "pierre-dark" },
  github: { light: "github-light-default", dark: "github-dark-default" },
  one: { light: "one-light", dark: "one-dark-pro" },
  solarized: { light: "solarized-light", dark: "solarized-dark" },
  catppuccin: { light: "catppuccin-latte", dark: "catppuccin-mocha" },
  vitesse: { light: "vitesse-light", dark: "vitesse-dark" },
};

/** Colours of added and removed lines; the classic green and red are the library's own. */
const CHANGE_STYLES: Record<typeof DIFF_CHANGES.fallback, CSSProperties> = {
  classic: STYLE,
  colorblind: {
    ...STYLE,
    "--diffs-addition-color-override": "#3b82f6",
    "--diffs-deletion-color-override": "#f59e0b",
  } as CSSProperties,
};

/** One review conversation with optional controls supplied by the pull request page. */
export function Thread({ thread, now, actions }: { thread: PullThread; now: number; actions?: ReactNode }) {
  return (
    <div
      // focused by the shortcut that goes to the next unresolved thread
      tabIndex={-1}
      data-thread={thread.id}
      className={cn(
        "space-y-2 rounded-lg border bg-card p-2 font-sans text-card-foreground",
        thread.isResolved && "opacity-60",
      )}
    >
      {thread.isResolved && <p className="text-xs text-muted-foreground">Resolved</p>}
      {thread.comments.map((comment, index) => (
        <Fragment key={comment.url}>
          {index === 1 && thread.omittedReplies > 0 && (
            <p className="text-xs text-muted-foreground">
              {thread.omittedReplies} {thread.omittedReplies === 1 ? "earlier reply" : "earlier replies"} hidden.{" "}
              <a href={thread.comments[0]?.url} target="_blank" rel="noreferrer" className="underline">
                Read the full thread on GitHub
              </a>
            </p>
          )}
          <div className="space-y-0.5">
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{comment.author ?? "unknown"}</span>,{" "}
              <a href={comment.url} target="_blank" rel="noreferrer" className="hover:underline">
                {ago(comment.createdAt, now)} ago
              </a>
              {comment.pending && <span className="ml-1 text-warn">Pending</span>}
            </p>
            <Markdown text={comment.body} />
          </div>
        </Fragment>
      ))}
      {actions}
    </div>
  );
}

/** The diff look chosen in the settings: syntax theme, light or dark, word highlights, wrapping and colours. */
function useDiffLook() {
  const dark = useDark();
  const syntax = useSetting(DIFF_SYNTAX);
  const changes = useSetting(DIFF_CHANGES);
  const words = useSetting(DIFF_WORDS);
  const overflow = useSetting(DIFF_WRAP);
  return { dark, syntax, words, overflow, style: CHANGE_STYLES[changes] };
}

/** The diff of two texts, such as one notebook cell before and after; `name` picks the highlighting. */
export function TextsDiff({ name, before, after }: { name: string; before: string; after: string }) {
  const { dark, syntax, words, overflow, style } = useDiffLook();
  const options = useMemo(
    (): FileDiffOptions<undefined, undefined> => ({
      diffStyle: "unified",
      theme: SYNTAX_THEMES[syntax],
      themeType: dark ? "dark" : "light",
      lineDiffType: words,
      overflow,
      disableFileHeader: true,
    }),
    [dark, syntax, words, overflow],
  );
  return (
    <MultiFileDiff
      oldFile={{ name, contents: before }}
      newFile={{ name, contents: after }}
      options={options}
      style={style}
    />
  );
}

/**
 * Scroll the line of the new side into view once the viewer has drawn it. The viewer draws into an
 * open shadow root, a moment after it mounts.
 */
function useScrollToLine(box: React.RefObject<HTMLDivElement | null>, line: number | undefined, patch: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new patch is drawn anew, so the line is looked up again
  useEffect(() => {
    if (!line) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      const hosts = [...(box.current?.querySelectorAll("*") ?? [])].filter((element) => element.shadowRoot);
      const row = hosts
        .flatMap((host) => [...(host.shadowRoot?.querySelectorAll(`[data-line="${line}"]`) ?? [])])
        .find((element) => element.getAttribute("data-line-type") !== "change-deletion");
      if (row || ++tries > 40) window.clearInterval(timer);
      row?.scrollIntoView({ block: "center" });
    }, 50);
    return () => window.clearInterval(timer);
  }, [box, line, patch]);
}

/** What each button on a fold of unchanged lines does; "up" and "down" are the library's names. */
const EXPAND_LABELS = {
  "data-expand-both": "Show the unchanged lines",
  "data-expand-up": "Show more unchanged lines after the change above",
  "data-expand-down": "Show more unchanged lines before the change below",
};

/**
 * Keyboard use of the buttons that expand unchanged lines, which the viewer draws for the mouse
 * only: Tab reaches them, and Enter or Space presses them. The viewer draws the diff anew after
 * each press, so the focus is put back on the same fold while any of it is left.
 */
function useExpandKeys() {
  const pressed = useRef<string | null>(null);
  return useMemo(
    () => ({
      onPostRender: (host: HTMLElement, viewer: { fileDiff?: FileDiffMetadata }) => {
        const root = host.shadowRoot;
        const buttons = [...(root?.querySelectorAll<HTMLElement>("[data-expand-button]") ?? [])];
        for (const button of buttons) {
          button.tabIndex = 0;
          for (const [name, label] of Object.entries(EXPAND_LABELS)) {
            if (button.hasAttribute(name)) button.ariaLabel = label;
          }
        }
        if (pressed.current === null || (document.activeElement !== document.body && document.activeElement !== host))
          return;
        const fold = `[data-expand-index="${pressed.current}"]`;
        buttons
          .find((button) => button.closest(fold) && button.getClientRects().length > 0)
          ?.focus({ preventScroll: true });
        // drawn once more when the files are read, and then done with
        if (viewer.fileDiff?.isPartial === false) pressed.current = null;
      },
      onKeyDown: (event: KeyboardEvent) => {
        const button = event.nativeEvent.composedPath()[0];
        if (!(button instanceof HTMLElement) || !button.matches("[data-expand-button]")) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (event.repeat) return;
        pressed.current = button.closest<HTMLElement>("[data-expand-index]")?.dataset.expandIndex ?? null;
        button.click();
      },
      onBlur: (event: React.FocusEvent) => {
        // moved on to something else, rather than the button being drawn anew
        if (event.relatedTarget) pressed.current = null;
      },
    }),
    [],
  );
}

const REVIEW_NUMBERS = '[data-column-number]:is([data-line-type="change-addition"],[data-line-type="change-deletion"])';

/** A text diff with optional controls for commenting or opening a line in the editor. */
export function Diff({
  patch,
  threads,
  diffStyle,
  now,
  onOpenLine,
  onReviewLine,
  renderThread,
  line,
  loadFiles,
}: {
  /** A whole one-file patch, header included (see `filePatch`); whitespace is hidden here when the settings say so. */
  patch: string;
  /** Threads of this file whose line is in the patch; any other would not be drawn. */
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
  /** Called with a line number of the new side when its number is clicked, to open it in an editor. */
  onOpenLine?: (line: number) => void;
  /** Open a review composer from a diff line number. */
  onReviewLine?: (side: PullThread["side"], line: number, changed: boolean) => void;
  renderThread?: (thread: PullThread) => ReactNode;
  /** A line of the new side to mark and scroll to. */
  line?: number;
  /** Reads the whole file on both sides, so unchanged lines can be expanded; without it they cannot. Keep it stable. */
  loadFiles?: FileDiffOptions<undefined, undefined>["loadDiffFiles"];
}) {
  const { dark, syntax, words, overflow, style } = useDiffLook();
  const shown = useShownPatch(patch);
  const box = useRef<HTMLDivElement>(null);
  useScrollToLine(box, line, shown);
  const { onPostRender, onKeyDown, onBlur } = useExpandKeys();
  // one annotation per side and line, holding every thread that sits there
  const annotations = useMemo(
    () =>
      [...Map.groupBy(threads, (thread) => `${thread.side}:${thread.line}`).values()].map(
        (group): DiffLineAnnotation<PullThread[]> => ({
          side: group[0]?.side === "LEFT" ? "deletions" : "additions",
          lineNumber: group[0]?.line ?? 0,
          metadata: group,
        }),
      ),
    [threads],
  );
  const options = useMemo(
    (): FileDiffOptions<PullThread[], undefined> => ({
      diffStyle,
      theme: SYNTAX_THEMES[syntax],
      themeType: dark ? "dark" : "light",
      lineDiffType: words,
      overflow,
      // the page draws its own file header
      disableFileHeader: true,
      ...(loadFiles && { loadDiffFiles: loadFiles }),
      onPostRender: (host, viewer, phase) => {
        if (phase !== "unmount") {
          if (loadFiles) onPostRender(host, viewer);
          const selector = onReviewLine ? REVIEW_NUMBERS : "[data-review-number]";
          for (const number of host.shadowRoot?.querySelectorAll<HTMLElement>(selector) ?? []) {
            number.toggleAttribute("data-review-number", Boolean(onReviewLine));
            if (onReviewLine) {
              number.tabIndex = 0;
              number.setAttribute("role", "button");
              const added = number.dataset.lineType === "change-addition";
              const line = Number(number.dataset.columnNumber);
              number.setAttribute("aria-label", `Comment on ${added ? "added" : "removed"} line ${line}`);
              number.onkeydown = (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                if (!event.repeat) onReviewLine(added ? "RIGHT" : "LEFT", line, true);
              };
            } else {
              number.removeAttribute("tabindex");
              number.removeAttribute("role");
              number.removeAttribute("aria-label");
              number.onkeydown = null;
            }
          }
        }
      },
      ...(onReviewLine && {
        unsafeCSS: `[data-review-number] { cursor: pointer; } [data-review-number]:is(:hover,:focus-visible) { text-decoration: underline; outline: 1px solid currentColor; outline-offset: -1px; }`,
      }),
      ...((onOpenLine || onReviewLine) && {
        onLineNumberClick: ({ annotationSide, lineNumber, lineType }) => {
          if (onReviewLine) {
            onReviewLine(
              annotationSide === "additions" ? "RIGHT" : "LEFT",
              lineNumber,
              lineType === "change-addition" || lineType === "change-deletion",
            );
          } else if (annotationSide === "additions") onOpenLine?.(lineNumber);
        },
      }),
    }),
    [diffStyle, dark, syntax, words, overflow, onOpenLine, onReviewLine, loadFiles, onPostRender],
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are for the buttons the viewer draws inside
    <div ref={box} onKeyDown={onKeyDown} onBlur={onBlur}>
      <PatchDiff
        patch={shown}
        options={options}
        selectedLines={line ? { start: line, end: line, side: "additions" } : null}
        style={style}
        lineAnnotations={annotations}
        renderAnnotation={(annotation) => (
          <div className="space-y-2 whitespace-normal px-3 py-2">
            {annotation.metadata.map((thread) =>
              renderThread ? renderThread(thread) : <Thread key={thread.id} thread={thread} now={now} />,
            )}
          </div>
        )}
      />
    </div>
  );
}
