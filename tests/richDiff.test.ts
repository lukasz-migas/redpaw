import { describe, expect, it } from "vitest";
import { blobType, richKind } from "../src/shared/files.ts";
import {
  foldSame,
  notebookDiff,
  parseDelimited,
  parseNotebook,
  sequenceDiff,
  tableDiff,
} from "../src/shared/richDiff.ts";

const letters = (text: string) => text.split("");
const shape = (ops: ReturnType<typeof sequenceDiff<string>>) =>
  ops?.map((op) =>
    op.kind === "same"
      ? op.a
      : op.kind === "changed"
        ? `${op.a}>${op.b}`
        : op.kind === "removed"
          ? `-${op.a}`
          : `+${op.b}`,
  );

describe("sequenceDiff", () => {
  it("keeps the longest common run and pairs what changed between matches", () => {
    expect(shape(sequenceDiff(letters("abcd"), letters("abcd"), String))).toEqual(["a", "b", "c", "d"]);
    expect(shape(sequenceDiff(letters("abcd"), letters("axcd"), String))).toEqual(["a", "b>x", "c", "d"]);
    expect(shape(sequenceDiff(letters("abc"), letters("ac"), String))).toEqual(["a", "-b", "c"]);
    expect(shape(sequenceDiff(letters("ac"), letters("abbc"), String))).toEqual(["a", "+b", "+b", "c"]);
    expect(shape(sequenceDiff(letters("abcde"), letters("aXYde"), String))).toEqual(["a", "b>X", "c>Y", "d", "e"]);
    expect(shape(sequenceDiff([], letters("ab"), String))).toEqual(["+a", "+b"]);
    // a moved item: one side keeps it, the other shows it removed and added
    expect(shape(sequenceDiff(letters("abc"), letters("bca"), String))).toEqual(["-a", "b", "c", "+a"]);
  });

  it("gives up on middles too long to compare", () => {
    const many = (prefix: string) => Array.from({ length: 2100 }, (_, index) => `${prefix}${index}`);
    expect(sequenceDiff(many("a"), many("b"), String)).toBeNull();
    // long equal ends are trimmed first, so they cost nothing
    const same = Array.from({ length: 100_000 }, (_, index) => `${index}`);
    expect(sequenceDiff(same, [...same.slice(0, 50), "x", ...same.slice(50)], String)?.length).toBe(100_001);
  });

  it("folds long unchanged runs, keeping context next to changes", () => {
    const ops = sequenceDiff(letters("abcdefgh"), letters("abcdeXgh"), String) ?? [];
    expect(foldSame(ops, 1).map((op) => (op.kind === "folded" ? op.count : op.kind))).toEqual([
      4,
      "same",
      "changed",
      "same",
      "same",
    ]);
  });
});

describe("tables", () => {
  it("reads quoted fields, doubled quotes, CRLF and tabs", () => {
    expect(parseDelimited('a,"b,c","say ""hi"""\r\n1,2,3\n', ",")).toEqual([
      ["a", "b,c", 'say "hi"'],
      ["1", "2", "3"],
    ]);
    expect(parseDelimited("x\ty\n1\t2", "\t")).toEqual([
      ["x", "y"],
      ["1", "2"],
    ]);
    expect(parseDelimited('"multi\nline",z', ",")).toEqual([["multi\nline", "z"]]);
  });

  it("matches rows and marks changed ones", () => {
    const ops = tableDiff("id,v\n1,a\n2,b\n3,c\n", "id,v\n1,a\n2,B\n3,c\n4,d\n", ",") ?? [];
    expect(ops.map((op) => op.kind)).toEqual(["same", "same", "changed", "same", "added"]);
    expect(ops[2]).toEqual({ kind: "changed", a: ["2", "b"], b: ["2", "B"] });
  });
});

const notebook = (cells: unknown[], language = "python") =>
  JSON.stringify({ cells, metadata: { language_info: { name: language } }, nbformat: 4 });

describe("notebooks", () => {
  const code = (source: string[], outputs: unknown[] = [], count: number | null = 1) => ({
    cell_type: "code",
    source,
    outputs,
    execution_count: count,
    metadata: {},
  });

  it("reads cells with their text, error and picture outputs", () => {
    const parsed = parseNotebook(
      notebook([
        { cell_type: "markdown", source: "# Title", metadata: { tags: ["x"] } },
        code(
          ["import x\n", "x.run()"],
          [
            { output_type: "stream", name: "stdout", text: ["done\n"] },
            { output_type: "execute_result", data: { "text/plain": ["42"], "text/html": "<b>42</b>" } },
            { output_type: "display_data", data: { "image/png": "iVBO\nRw==", "text/plain": "<Figure>" } },
            { output_type: "error", ename: "ValueError", evalue: "bad", traceback: [] },
          ],
          3,
        ),
      ]),
    );
    expect(parsed?.language).toBe("python");
    expect(parsed?.cells[0]).toEqual({
      type: "markdown",
      source: "# Title",
      outputs: [],
      count: null,
      metadata: '{\n  "tags": [\n    "x"\n  ]\n}',
    });
    expect(parsed?.cells[1]).toMatchObject({ source: "import x\nx.run()", count: 3, metadata: "" });
    expect(parsed?.cells[1]?.outputs).toEqual([
      { kind: "text", text: "done\n", error: false },
      { kind: "text", text: "42", error: false },
      { kind: "image", src: "data:image/png;base64,iVBORw==" },
      { kind: "text", text: "ValueError: bad", error: true },
    ]);
    expect(parseNotebook("{nope")).toBeNull();
    expect(parseNotebook('{"cells": 3}')).toBeNull();
  });

  it("matches cells by source, and calls a cell with new outputs changed", () => {
    const before = parseNotebook(
      notebook([code(["a"]), code(["b"], [{ output_type: "stream", text: "1" }]), code(["c"])]),
    );
    const after = parseNotebook(
      notebook([code(["a"], [], 7), code(["b"], [{ output_type: "stream", text: "2" }]), code(["c2"]), code(["d"])]),
    );
    const ops = notebookDiff(before?.cells ?? [], after?.cells ?? []);
    // a new execution count alone is not a change
    expect(ops.map((op) => op.kind)).toEqual(["same", "changed", "changed", "added"]);
  });
});

describe("file kinds", () => {
  it("serves pictures as themselves and rich text files as plain text only", () => {
    expect(richKind("a/Analysis.IPYNB")).toBe("notebook");
    expect(richKind("README.md")).toBe("markdown");
    expect(richKind("data.tsv")).toBe("table");
    expect(richKind("main.py")).toBeNull();
    expect(blobType("logo.svg")).toBe("image/svg+xml");
    expect(blobType("data.csv")).toBe("text/plain; charset=utf-8");
    expect(blobType("main.py")).toBeNull();
  });
});
