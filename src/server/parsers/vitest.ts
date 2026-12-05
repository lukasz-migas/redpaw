import type { TestFailure } from "../../shared/types.ts";
import { type LogParser, sum } from "./parser.ts";

/** "      Tests  1 failed | 1855 passed | 99 skipped | 1 todo (1956)"; jest writes "Tests:" instead. */
const TOTALS = /^\s*Tests {2,}(\d.*)$/;
/** " FAIL   project  test/a.test.ts:59 > suite > test name", under "Failed Tests". */
const FAILURE = /^\s+FAIL\s+(\S.*)$/;

export const vitest: LogParser = {
  name: "vitest",
  parse(lines) {
    const totals = lines.flatMap((line) => TOTALS.exec(line)?.[1] ?? []);
    if (totals.length === 0) return null;
    const failures: TestFailure[] = [];
    let waiting: TestFailure[] = []; // tests that failed the same way are listed together above one error
    for (const line of lines) {
      const name = FAILURE.exec(line)?.[1];
      if (name) {
        const failure = { name: name.replace(/\s{2,}/g, " "), message: "" };
        failures.push(failure);
        waiting.push(failure);
      } else if (waiting.length > 0 && line.trim()) {
        for (const failure of waiting) failure.message = line.trim();
        waiting = [];
      }
    }
    return {
      source: "vitest",
      passed: sum(totals, "passed"),
      failed: sum(totals, "failed"),
      skipped: sum(totals, "skipped"),
      failures,
    };
  },
};
