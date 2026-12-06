/**
 * The diff of a file, drawn the way it reads best: pictures side by side, notebook cells instead of
 * JSON, markdown rendered, and CSV or TSV as a table. Each rich view has a switch back to the text
 * diff, which every other file shows directly.
 */

import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { imageType, type RichKind, richKind } from "../../shared/files.ts";
import {
  type CellOutput,
  foldSame,
  type NotebookCell,
  notebookDiff,
  parseNotebook,
  type SequenceOp,
  tableDiff,
} from "../../shared/richDiff.ts";
import { TextsDiff } from "./Diff.tsx";
import { ErrorText } from "./form.tsx";
import { PictureOrText } from "./ImageDiff.tsx";
import { Markdown } from "./Markdown.tsx";

/** The text of one side, or null when the file does not exist there (404) or the side is missing. */
function useSideText(url: string | null) {
  return useQuery({
    queryKey: ["blob-text", url],
    enabled: url !== null,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const response = await fetch(url as string);
      if (response.status === 404) return null;
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
      }
      return response.text();
    },
  });
}

const RENDERED_LABEL: Record<RichKind, string> = { notebook: "Cells", markdown: "Rendered", table: "Table" };

/**
 * The diff of `file`: rich for a picture, notebook, markdown, CSV or TSV (from the `before` and
 * `after` addresses), the text diff from `text` for anything else.
 */
export function RichDiff({
  file,
  before,
  after,
  text,
}: {
  file: string;
  before: string | null;
  after: string | null;
  text: () => ReactNode;
}) {
  const kind = richKind(file);
  // markdown reads fine as text, so its rendered view waits for a click
  const [rendered, setRendered] = useState(kind !== "markdown");
  if (imageType(file)) return <PictureOrText file={file} before={before} after={after} text={text} />;
  if (!kind) return <>{text()}</>;
  return (
    <div>
      <div className="flex gap-1 px-3 pt-2">
        {[true, false].map((value) => (
          <Button
            key={String(value)}
            variant={rendered === value ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={rendered === value}
            onClick={() => setRendered(value)}
          >
            {value ? RENDERED_LABEL[kind] : "Text"}
          </Button>
        ))}
      </div>
      {rendered ? <RenderedSides kind={kind} file={file} before={before} after={after} text={text} /> : text()}
    </div>
  );
}

function RenderedSides({
  kind,
  file,
  before,
  after,
  text,
}: {
  kind: RichKind;
  file: string;
  before: string | null;
  after: string | null;
  text: () => ReactNode;
}) {
  const old = useSideText(before);
  const now = useSideText(after);
  if (old.isLoading || now.isLoading) return <p className="p-3 text-sm text-muted-foreground">Reading file</p>;
  if (old.error || now.error) return <ErrorText error={old.error ?? now.error} className="p-3" />;
  const sides = { before: old.data ?? null, after: now.data ?? null };
  if (kind === "markdown") return <MarkdownSides {...sides} />;
  if (kind === "table")
    return <TableDiff {...sides} delimiter={file.toLowerCase().endsWith(".tsv") ? "\t" : ","} text={text} />;
  return <NotebookDiff {...sides} text={text} />;
}

function Side({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

function MarkdownSides({ before, after }: { before: string | null; after: string | null }) {
  const missing = (what: string) => <p className="text-sm text-muted-foreground">{what}</p>;
  return (
    <div className="grid gap-4 p-3 md:grid-cols-2">
      <Side label="Before">{before === null ? missing("New file") : <Markdown text={before} images={false} />}</Side>
      <Side label="After">{after === null ? missing("Deleted") : <Markdown text={after} images={false} />}</Side>
    </div>
  );
}

const ROW_TONE = {
  same: "",
  changed: "bg-amber-500/10",
  removed: "bg-red-500/10 text-muted-foreground line-through",
  added: "bg-emerald-500/10",
} as const;
const ROW_MARK = { same: "", changed: "~", removed: "-", added: "+" } as const;
/** Most rows drawn; the rest is counted. */
const MAX_DRAWN_ROWS = 500;

function TableDiff({
  before,
  after,
  delimiter,
  text,
}: {
  before: string | null;
  after: string | null;
  delimiter: string;
  text: () => ReactNode;
}) {
  const ops = tableDiff(before ?? "", after ?? "", delimiter);
  if (!ops) {
    return (
      <div>
        <p className="px-3 pt-2 text-xs text-muted-foreground">
          Too many rows for the table view; showing the text diff.
        </p>
        {text()}
      </div>
    );
  }
  const items = foldSame(ops);
  const drawn = items.slice(0, MAX_DRAWN_ROWS);
  return (
    <div className="overflow-x-auto p-3">
      <table className="text-xs">
        <tbody>
          {drawn.map((item, index) => {
            if (item.kind === "folded") {
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity besides their place
                <tr key={index}>
                  <td colSpan={999} className="px-2 py-1 text-muted-foreground">
                    {item.count} unchanged row{item.count === 1 ? "" : "s"}
                  </td>
                </tr>
              );
            }
            const row = item.kind === "removed" ? item.a : item.b;
            const old = item.kind === "changed" ? item.a : null;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity besides their place
              <tr key={index} className={cn("border-b border-border/50", ROW_TONE[item.kind])}>
                <td className="w-4 px-1 text-center font-mono text-muted-foreground">{ROW_MARK[item.kind]}</td>
                {row.map((cell, column) => {
                  const was = old?.[column];
                  const edited = old !== null && was !== cell;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a column is its place
                    <td key={column} className={cn("max-w-64 truncate px-2 py-1", edited && "bg-amber-500/20")}>
                      {edited && was !== undefined && (
                        <span className="mr-1 text-muted-foreground line-through">{was}</span>
                      )}
                      {cell}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      {items.length > drawn.length && (
        <p className="pt-2 text-xs text-muted-foreground">{items.length - drawn.length} more rows not drawn</p>
      )}
    </div>
  );
}

const LANGUAGE_FILE: Record<string, string> = {
  python: "cell.py",
  r: "cell.r",
  julia: "cell.jl",
  javascript: "cell.js",
};

function Outputs({ outputs }: { outputs: CellOutput[] }) {
  if (outputs.length === 0) return <p className="text-xs text-muted-foreground">No output</p>;
  return (
    <div className="space-y-1">
      {outputs.map((output, index) =>
        output.kind === "image" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: outputs have no identity besides their place
          <img key={index} src={output.src} alt="Cell output" className="max-h-80 max-w-full rounded border bg-white" />
        ) : (
          <pre
            // biome-ignore lint/suspicious/noArrayIndexKey: outputs have no identity besides their place
            key={index}
            className={cn(
              "max-h-48 overflow-auto rounded bg-muted/50 p-2 text-xs whitespace-pre-wrap",
              output.error && "text-red-500",
            )}
          >
            {output.text}
          </pre>
        ),
      )}
    </div>
  );
}

const CELL_TONE = {
  same: "border-l-transparent",
  changed: "border-l-amber-500",
  removed: "border-l-red-500",
  added: "border-l-emerald-500",
} as const;

function Cell({ op, details, language }: { op: SequenceOp<NotebookCell>; details: boolean; language: string }) {
  const old = op.kind === "added" ? null : op.a;
  const cell = op.kind === "removed" ? op.a : op.b;
  const name = cell.type === "markdown" ? "cell.md" : (LANGUAGE_FILE[language.toLowerCase()] ?? "cell.txt");
  const outputsChanged =
    old !== null && op.kind !== "removed" && JSON.stringify(old.outputs) !== JSON.stringify(cell.outputs);
  const label = { same: "", changed: "changed", removed: "removed", added: "added" }[op.kind];
  return (
    <div className={cn("space-y-1.5 border-l-2 py-2 pl-3", CELL_TONE[op.kind])}>
      <p className="text-xs text-muted-foreground">
        {cell.type} cell{label && `, ${label}`}
        {details &&
          cell.count !== null &&
          ` [${old && old.count !== cell.count ? `${old.count ?? " "} > ` : ""}${cell.count}]`}
      </p>
      {op.kind === "changed" && old && old.source !== cell.source ? (
        <TextsDiff name={name} before={old.source} after={cell.source} />
      ) : (
        <pre
          className={cn(
            "max-h-64 overflow-auto rounded bg-muted/30 p-2 text-xs",
            op.kind === "removed" && "line-through opacity-70",
          )}
        >
          {cell.source}
        </pre>
      )}
      {cell.type === "code" &&
        (outputsChanged && old ? (
          <div className="grid gap-2 md:grid-cols-2">
            <Side label="Output before">
              <Outputs outputs={old.outputs} />
            </Side>
            <Side label="Output after">
              <Outputs outputs={cell.outputs} />
            </Side>
          </div>
        ) : (
          op.kind !== "same" && cell.outputs.length > 0 && <Outputs outputs={cell.outputs} />
        ))}
      {details && (old?.metadata ?? "") !== cell.metadata && (
        <TextsDiff name="metadata.json" before={old?.metadata ?? ""} after={cell.metadata} />
      )}
    </div>
  );
}

function NotebookDiff({ before, after, text }: { before: string | null; after: string | null; text: () => ReactNode }) {
  const [details, setDetails] = useState(false);
  const old = before === null ? { cells: [], language: "python" } : parseNotebook(before);
  const now = after === null ? { cells: [], language: "python" } : parseNotebook(after);
  if (!old || !now) {
    return (
      <div>
        <p className="px-3 pt-2 text-xs text-muted-foreground">
          Not a notebook that can be read; showing the text diff.
        </p>
        {text()}
      </div>
    );
  }
  const items = foldSame(notebookDiff(old.cells, now.cells), 1);
  return (
    <div className="space-y-1 p-3">
      <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <input type="checkbox" checked={details} onChange={(event) => setDetails(event.target.checked)} />
        Show execution counts and metadata
      </label>
      {items.map((item, index) =>
        item.kind === "folded" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: cells have no identity besides their place
          <p key={index} className="py-1 text-xs text-muted-foreground">
            {item.count} unchanged cell{item.count === 1 ? "" : "s"}
          </p>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: cells have no identity besides their place
          <Cell key={index} op={item} details={details} language={now.language || old.language} />
        ),
      )}
    </div>
  );
}
