/**
 * The pure part of the rich diffs: a sequence diff matching items by a key, then the readers for
 * notebook cells and table rows built on it.
 */

export type SequenceOp<T> =
  | { kind: "same"; a: T; b: T }
  | { kind: "changed"; a: T; b: T }
  | { kind: "removed"; a: T }
  | { kind: "added"; b: T };

/** Most cells of the comparison table; a larger middle part is not compared. */
const MAX_LCS_CELLS = 4_000_000;

/**
 * The longest common subsequence of `a` and `b` by `key`, as operations in order. Within each run
 * between matches, removed and added items are paired up as changed, then the rest follow. Null
 * when the parts that differ are too long to compare.
 */
export function sequenceDiff<T>(a: T[], b: T[], key: (item: T) => string): SequenceOp<T>[] | null {
  const keysA = a.map(key);
  const keysB = b.map(key);
  let start = 0;
  while (start < a.length && start < b.length && keysA[start] === keysB[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && keysA[endA - 1] === keysB[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) return null;
  // lengths[i][j]: the common subsequence of a[start+i..] and b[start+j..]
  const lengths = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[at(i, j)] =
        keysA[start + i] === keysB[start + j]
          ? (lengths[at(i + 1, j + 1)] ?? 0) + 1
          : Math.max(lengths[at(i + 1, j)] ?? 0, lengths[at(i, j + 1)] ?? 0);
    }
  }
  const ops: SequenceOp<T>[] = [];
  for (let index = 0; index < start; index++) ops.push({ kind: "same", a: a[index] as T, b: b[index] as T });
  let removed: T[] = [];
  let added: T[] = [];
  const flush = () => {
    const pairs = Math.min(removed.length, added.length);
    for (let index = 0; index < pairs; index++) {
      ops.push({ kind: "changed", a: removed[index] as T, b: added[index] as T });
    }
    for (const item of removed.slice(pairs)) ops.push({ kind: "removed", a: item });
    for (const item of added.slice(pairs)) ops.push({ kind: "added", b: item });
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && keysA[start + i] === keysB[start + j]) {
      flush();
      ops.push({ kind: "same", a: a[start + i] as T, b: b[start + j] as T });
      i++;
      j++;
    } else if (j >= m || (i < n && (lengths[at(i + 1, j)] ?? 0) >= (lengths[at(i, j + 1)] ?? 0))) {
      removed.push(a[start + i] as T);
      i++;
    } else {
      added.push(b[start + j] as T);
      j++;
    }
  }
  flush();
  for (let index = 0; index < a.length - endA; index++) {
    ops.push({ kind: "same", a: a[endA + index] as T, b: b[endB + index] as T });
  }
  return ops;
}

/** Long runs of unchanged items folded into a count, keeping `context` items next to each change. */
export function foldSame<T>(ops: SequenceOp<T>[], context = 2): (SequenceOp<T> | { kind: "folded"; count: number })[] {
  const out: (SequenceOp<T> | { kind: "folded"; count: number })[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index]?.kind !== "same") {
      out.push(ops[index] as SequenceOp<T>);
      index++;
      continue;
    }
    let end = index;
    while (end < ops.length && ops[end]?.kind === "same") end++;
    const head = index === 0 ? 0 : context;
    const tail = end === ops.length ? 0 : context;
    // folding a single item would save nothing
    if (end - index > head + tail + 1) {
      out.push(...ops.slice(index, index + head));
      out.push({ kind: "folded", count: end - index - head - tail });
      out.push(...ops.slice(end - tail, end));
    } else {
      out.push(...ops.slice(index, end));
    }
    index = end;
  }
  return out;
}

/** Rows of a CSV or TSV text, with quoted fields (and "" inside them) read as one value. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Most rows a side may have for the table diff; a longer file shows the text diff. */
export const MAX_TABLE_ROWS = 5000;

/** The rows of two versions of a table, matched; null when a side is too long to compare. */
export function tableDiff(before: string, after: string, delimiter: string): SequenceOp<string[]>[] | null {
  const [a, b] = [parseDelimited(before, delimiter), parseDelimited(after, delimiter)];
  if (a.length > MAX_TABLE_ROWS || b.length > MAX_TABLE_ROWS) return null;
  return sequenceDiff(a, b, (row) => JSON.stringify(row));
}

/** One output of a notebook cell, as the diff shows it. */
export type CellOutput = { kind: "text"; text: string; error: boolean } | { kind: "image"; src: string };

export interface NotebookCell {
  type: string;
  source: string;
  outputs: CellOutput[];
  count: number | null;
  /** The cell's metadata as indented JSON, or "" when it has none. */
  metadata: string;
}

const joined = (value: unknown): string =>
  Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "";

const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif"];

/** What a diff shows of one output: its text or its picture; HTML and widgets fall back to their plain text. */
function readOutput(output: Record<string, unknown>): CellOutput | null {
  if (output.output_type === "stream") return { kind: "text", text: joined(output.text), error: false };
  if (output.output_type === "error") {
    return { kind: "text", text: `${String(output.ename)}: ${String(output.evalue)}`, error: true };
  }
  const data = (output.data ?? {}) as Record<string, unknown>;
  const mime = IMAGE_MIMES.find((candidate) => typeof data[candidate] === "string");
  if (mime) return { kind: "image", src: `data:${mime};base64,${String(data[mime]).replace(/\s/g, "")}` };
  if (data["image/svg+xml"] !== undefined) return { kind: "text", text: "(an SVG picture)", error: false };
  if (data["text/plain"] !== undefined) return { kind: "text", text: joined(data["text/plain"]), error: false };
  return null;
}

/** The cells of a notebook and the language of its code, or null when the text is not a notebook. */
export function parseNotebook(text: string): { cells: NotebookCell[]; language: string } | null {
  let notebook: Record<string, unknown>;
  try {
    notebook = JSON.parse(text);
  } catch {
    return null;
  }
  if (!notebook || !Array.isArray(notebook.cells)) return null;
  const metadata = (notebook.metadata ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const language = String(metadata.language_info?.name ?? metadata.kernelspec?.language ?? "python");
  const cells = (notebook.cells as Record<string, unknown>[]).map((cell) => {
    const meta = cell.metadata && typeof cell.metadata === "object" ? cell.metadata : {};
    return {
      type: String(cell.cell_type ?? "code"),
      source: joined(cell.source),
      outputs: (Array.isArray(cell.outputs) ? cell.outputs : [])
        .map((output) => readOutput(output as Record<string, unknown>))
        .filter((output): output is CellOutput => output !== null),
      count: typeof cell.execution_count === "number" ? cell.execution_count : null,
      metadata: Object.keys(meta).length > 0 ? JSON.stringify(meta, null, 2) : "",
    };
  });
  return { cells, language };
}

/** The cells of two notebooks, matched by their type and source; a cell whose outputs differ is changed. */
export function notebookDiff(before: NotebookCell[], after: NotebookCell[]): SequenceOp<NotebookCell>[] {
  const ops = sequenceDiff(before, after, (cell) => `${cell.type}\n${cell.source}`) ?? [
    ...before.map((cell) => ({ kind: "removed" as const, a: cell })),
    ...after.map((cell) => ({ kind: "added" as const, b: cell })),
  ];
  return ops.map((op) =>
    op.kind === "same" && JSON.stringify(op.a.outputs) !== JSON.stringify(op.b.outputs)
      ? { ...op, kind: "changed" }
      : op,
  );
}
