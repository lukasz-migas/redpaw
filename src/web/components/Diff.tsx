/**
 * The diff of one file, drawn by @pierre/diffs (syntax highlighting, unified or side-by-side), with
 * existing review threads shown under the lines they belong to.
 */

import {
  type DiffLineAnnotation,
  type FileDiffOptions,
  MultiFileDiff,
  PatchDiff,
  type ThemesType,
} from "@pierre/diffs/react";
import { type CSSProperties, useEffect, useMemo, useRef } from "react";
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

/** One review conversation, read-only. */
export function Thread({ thread, now }: { thread: PullThread; now: number }) {
  return (
    <div
      // focused by the shortcut that goes to the next unresolved thread
      tabIndex={-1}
      data-thread={thread.comments[0]?.url}
      className={cn(
        "space-y-2 rounded-lg border bg-card p-2 font-sans text-card-foreground",
        thread.isResolved && "opacity-60",
      )}
    >
      {thread.isResolved && <p className="text-xs text-muted-foreground">Resolved</p>}
      {thread.comments.map((comment) => (
        <div key={comment.url} className="space-y-0.5">
          <p className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{comment.author ?? "unknown"}</span>,{" "}
            <a href={comment.url} target="_blank" rel="noreferrer" className="hover:underline">
              {ago(comment.createdAt, now)} ago
            </a>
          </p>
          <Markdown text={comment.body} />
        </div>
      ))}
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

export function Diff({
  patch,
  threads,
  diffStyle,
  now,
  onOpenLine,
  line,
}: {
  /** A whole one-file patch, header included (see `filePatch`); whitespace is hidden here when the settings say so. */
  patch: string;
  /** Threads of this file whose line is in the patch; any other would not be drawn. */
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
  /** Called with a line number of the new side when its number is clicked, to open it in an editor. */
  onOpenLine?: (line: number) => void;
  /** A line of the new side to mark and scroll to. */
  line?: number;
}) {
  const { dark, syntax, words, overflow, style } = useDiffLook();
  const shown = useShownPatch(patch);
  const box = useRef<HTMLDivElement>(null);
  useScrollToLine(box, line, shown);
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
      // the page draws its own file header, with the link to comment on GitHub
      disableFileHeader: true,
      ...(onOpenLine && {
        onLineNumberClick: ({ annotationSide, lineNumber }) => {
          if (annotationSide === "additions") onOpenLine(lineNumber);
        },
      }),
    }),
    [diffStyle, dark, syntax, words, overflow, onOpenLine],
  );
  return (
    <div ref={box}>
      <PatchDiff
        patch={shown}
        options={options}
        selectedLines={line ? { start: line, end: line, side: "additions" } : null}
        style={style}
        lineAnnotations={annotations}
        renderAnnotation={(annotation) => (
          <div className="space-y-2 whitespace-normal px-3 py-2">
            {annotation.metadata.map((thread) => (
              <Thread key={thread.comments[0]?.url} thread={thread} now={now} />
            ))}
          </div>
        )}
      />
    </div>
  );
}
