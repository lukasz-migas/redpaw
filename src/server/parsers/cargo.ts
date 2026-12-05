import type { TestFailure, TestReport } from "../../shared/types.ts";
import { count, type LogParser, sum } from "./parser.ts";

/** cargo-nextest: "     Summary [  15.410s] 1210/2087 tests run: 1207 passed, 3 failed, 12 skipped". */
const NEXTEST_TOTALS = /^\s*Summary \[.*?\] .*tests? run: (.*)$/;
/** cargo-nextest: "        FAIL [   0.286s] (1207/2087) crate::binary test_name". */
const NEXTEST_FAILURE = /^\s*(?:FAIL|SIGABRT|SIGSEGV|ABORT|TIMEOUT) \[.*?\] (?:\(\s*\d+\/\d+\) )?(\S.*)$/;
/** cargo test: "test result: FAILED. 2 passed; 1 failed; 0 ignored; ...", once per test binary. */
const TOTALS = /^test result: \w+\. (.*)$/;
const FAILURE = /^test (\S+)(?: - .*)? \.\.\. FAILED$/;
const PANIC = /^\s*thread '.*?' (?:\(\d+\) )?panicked at /;
/** How far below a test's name its panic is looked for. */
const REACH = 40;

/** The first panic in the lines after `from`, as "file:line:column: message". */
function panicMessage(lines: string[], from: number): string {
  for (let index = from + 1; index <= from + REACH && index < lines.length; index++) {
    const line = lines[index] as string;
    if (!PANIC.test(line)) continue;
    const where = line.replace(PANIC, "").trim();
    // the message is on the lines below; older toolchains wrote: panicked at 'message', file:line
    if (!where.endsWith(":")) return where;
    const text = lines.slice(index + 1, index + 4).find((below) => below.trim());
    return `${where} ${text?.trim() ?? ""}`.trim();
  }
  return "";
}

function nextest(lines: string[]): TestReport | null {
  const totals = lines.flatMap((line) => NEXTEST_TOTALS.exec(line)?.[1] ?? []).at(-1);
  if (totals === undefined) return null;
  const failures = new Map<string, TestFailure>(); // each failure is listed again under the summary
  lines.forEach((line, index) => {
    const name = NEXTEST_FAILURE.exec(line)?.[1];
    if (name && !failures.has(name)) failures.set(name, { name, message: panicMessage(lines, index) });
  });
  return {
    source: "cargo nextest",
    passed: count(totals, "passed"),
    failed: count(totals, "failed") ?? failures.size,
    skipped: count(totals, "skipped"),
    failures: [...failures.values()],
  };
}

function cargoTest(lines: string[]): TestReport | null {
  const totals = lines.flatMap((line) => TOTALS.exec(line)?.[1] ?? []);
  if (totals.length === 0) return null;
  const failures = lines.flatMap((line): TestFailure[] => {
    const name = FAILURE.exec(line)?.[1];
    if (!name) return [];
    // the output of a failed test is printed later, under "---- name stdout ----"
    const output = lines.indexOf(`---- ${name} stdout ----`);
    return [{ name, message: output < 0 ? "" : panicMessage(lines, output) }];
  });
  return {
    source: "cargo test",
    passed: sum(totals, "passed"),
    failed: sum(totals, "failed"),
    skipped: sum(totals, "ignored"),
    failures,
  };
}

export const cargo: LogParser = {
  name: "cargo",
  // nextest first: it prints the output of each failed test, which contains cargo test's own totals
  parse: (lines) => nextest(lines) ?? cargoTest(lines),
};
