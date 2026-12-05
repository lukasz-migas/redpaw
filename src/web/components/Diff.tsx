/**
 * The diff of one file, drawn by @pierre/diffs (syntax highlighting, unified or side-by-side), with
 * existing review threads shown under the lines they belong to.
 */

import { type DiffLineAnnotation, type FileDiffOptions, PatchDiff } from "@pierre/diffs/react";
import { type CSSProperties, useMemo } from "react";
import { cn } from "@/lib/utils";
import type { PullThread } from "../../shared/types.ts";
import { ago } from "../api.ts";
import { useDark } from "../theme.ts";
import { Markdown } from "./Markdown.tsx";

export type DiffStyle = "unified" | "split";

/** Sizes that match the rest of the page; colours come from the library's light or dark theme. */
const STYLE = { "--diffs-font-size": "12px", "--diffs-line-height": "20px" } as CSSProperties;

/** One review conversation, read-only. */
export function Thread({ thread, now }: { thread: PullThread; now: number }) {
  return (
    <div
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

export function Diff({
  patch,
  threads,
  diffStyle,
  now,
}: {
  /** A whole one-file patch, header included (see `filePatch`). */
  patch: string;
  /** Threads of this file whose line is in the patch; any other would not be drawn. */
  threads: PullThread[];
  diffStyle: DiffStyle;
  now: number;
}) {
  const dark = useDark();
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
      themeType: dark ? "dark" : "light",
      // the page draws its own file header, with the link to comment on GitHub
      disableFileHeader: true,
    }),
    [diffStyle, dark],
  );
  return (
    <PatchDiff
      patch={patch}
      options={options}
      style={STYLE}
      lineAnnotations={annotations}
      renderAnnotation={(annotation) => (
        <div className="space-y-2 whitespace-normal px-3 py-2">
          {annotation.metadata.map((thread) => (
            <Thread key={thread.comments[0]?.url} thread={thread} now={now} />
          ))}
        </div>
      )}
    />
  );
}
