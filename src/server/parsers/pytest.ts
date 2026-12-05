import type { TestFailure } from "../../shared/types.ts";
import { type LogParser, sum } from "./parser.ts";

/** "===== 1 failed, 1419 passed, 1 skipped in 4.39s =====", also with "(0:01:02)" after the time. */
const TOTALS = /^=+ (.*\d+ \w+.*) in [\d.]+s(?: \([\d:]+\))? =+$/;
/** "FAILED tests/test_a.py::test_b - AssertionError: ..." in the short summary. */
const SUMMARY_ENTRY = /^(?:FAILED|ERROR) (\S+)(?: - (.*))?$/;
/** "_____ test_b _____" above each traceback in the FAILURES and ERRORS sections. */
const HEADING = /^_{3,} (.+?) _{3,}$/;
const SECTION = /^=+ (.+?) =+$/;

export const pytest: LogParser = {
  name: "pytest",
  parse(lines) {
    const totals = lines.flatMap((line) => TOTALS.exec(line)?.[1] ?? []);
    if (totals.length === 0) return null;

    const listed: TestFailure[] = [];
    const headed: TestFailure[] = [];
    let inTracebacks = false;
    for (const line of lines) {
      const section = SECTION.exec(line)?.[1];
      if (section) inTracebacks = section === "FAILURES" || section === "ERRORS";
      const entry = SUMMARY_ENTRY.exec(line);
      if (entry) listed.push({ name: entry[1] as string, message: entry[2] ?? "" });
      if (!inTracebacks) continue;
      const heading = HEADING.exec(line)?.[1];
      const last = headed.at(-1);
      if (heading) headed.push({ name: heading, message: "" });
      else if (last && !last.message && /^E\s+\S/.test(line)) last.message = line.replace(/^E\s+/, "");
    }
    return {
      source: "pytest",
      passed: sum(totals, "passed"),
      failed: sum(totals, "failed") + sum(totals, "errors?"),
      skipped: sum(totals, "skipped"),
      // the short summary names the file as well, but a project can turn it off; the tracebacks are always there
      failures: listed.length > 0 ? listed : headed,
    };
  },
};
