import { XMLParser } from "fast-xml-parser";
import type { TestFailure, TestReport } from "../../shared/types.ts";

/** An element as the parser returns it: attributes under "@_name", text under "#text". */
type Element = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  htmlEntities: true, // also decodes numeric references such as &#10;
  isArray: (name) => name === "testsuite" || name === "testcase" || name === "failure" || name === "error",
});

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Every <testcase> below a node; suites can be nested inside each other. */
function testcases(node: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap(testcases);
  if (typeof node !== "object" || node === null) return [];
  const { testcase, testsuite, testsuites } = node as Element;
  return [...(Array.isArray(testcase) ? testcase : []), ...testcases(testsuite), ...testcases(testsuites)];
}

/**
 * Read a JUnit XML report (ADR 0009, layer 3). The format is loose, so this reads only what every
 * tool writes: one <testcase> per test, holding <failure>, <error> or <skipped> when it did not
 * pass. Null when the text has no test cases or is not readable XML.
 */
export function parseJunit(xml: string, source: string): TestReport | null {
  let cases: unknown[];
  try {
    cases = testcases(parser.parse(xml));
  } catch {
    return null;
  }
  if (cases.length === 0) return null;

  let skipped = 0;
  const failures: TestFailure[] = [];
  for (const item of cases) {
    const test: Element = typeof item === "object" && item !== null ? (item as Element) : {};
    const problem = [test.failure, test.error].flat().find((found) => found !== undefined);
    if (problem !== undefined) {
      // the message attribute if there is one, else the first line of the text inside the element
      const element: Element = typeof problem === "object" && problem !== null ? (problem as Element) : {};
      const message = text(element["@_message"]) || text(element["#text"]) || text(problem);
      const suite = text(test["@_classname"]);
      const name = text(test["@_name"]);
      failures.push({
        name: suite ? `${suite}::${name}` : name,
        message:
          message
            .split("\n")
            .find((line) => line.trim())
            ?.trim() ?? "",
      });
    } else if (test.skipped !== undefined) skipped++;
  }
  return { source, passed: cases.length - skipped - failures.length, failed: failures.length, skipped, failures };
}
