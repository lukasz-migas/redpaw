import type { TestFailure } from "../../shared/types.ts";
import { type LogParser, sum } from "./parser.ts";

/** "Tests:       1 failed, 28 skipped, 61626 passed, 61655 total". */
const TOTALS = /^Tests:\s+(\d.*)$/;
/** "  ● suite › test name" above the details of a failed test. */
const BULLET = /^\s+● (.+ › .+)$/;
/** "FAIL packages/a/test/index.js" above the failures of one file. */
const FAILED_FILE = /^FAIL (\S+)/;

export const jest: LogParser = {
  name: "jest",
  parse(lines) {
    const totals = lines.flatMap((line) => TOTALS.exec(line)?.[1] ?? []);
    if (totals.length === 0) return null;
    // jest prints every failure twice, where it happens and under "Summary of all failing tests"
    const tests = new Map<string, TestFailure>();
    const files = new Map<string, TestFailure>();
    let waiting: TestFailure | null = null;
    for (const line of lines) {
      const test = BULLET.exec(line)?.[1];
      const file = FAILED_FILE.exec(line)?.[1];
      if (test || file) {
        const seen = test ? tests : files;
        const name = (test ?? file) as string;
        waiting = seen.has(name) ? null : { name, message: "" };
        if (waiting) seen.set(name, waiting);
      } else if (waiting && line.trim()) {
        waiting.message = line.trim();
        waiting = null;
      }
    }
    return {
      source: "jest",
      passed: sum(totals, "passed"),
      failed: sum(totals, "failed"),
      skipped: sum(totals, "skipped"),
      // a custom reporter may not print the test names; the failed files are always named
      failures: [...(tests.size > 0 ? tests : files).values()],
    };
  },
};
