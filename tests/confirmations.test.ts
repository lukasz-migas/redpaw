import { describe, expect, it } from "vitest";
import { activeIndex, type PaletteItem, stepActive } from "../src/web/components/CommandPalette.tsx";
import { CONFIRM_GRACE_MS, confirmArmed } from "../src/web/components/ConfirmDialog.tsx";
import { issueRefs } from "../src/web/components/IssueBulkBar.tsx";

const item = (id: string): PaletteItem => ({ id, kind: "repo", title: id, detail: "", href: `#${id}` });

describe("palette highlight", () => {
  it("follows the highlighted item by id when a live update reorders the results", () => {
    const before = [item("a"), item("b"), item("c")];
    const after = [item("new"), item("c"), item("a"), item("b")];
    expect(activeIndex(before, "b")).toBe(1);
    // the same item stays highlighted, at its new place
    expect(activeIndex(after, "b")).toBe(3);
    expect(after[activeIndex(after, "b")]?.id).toBe("b");
  });

  it("highlights nothing when the item went, and the first when none was chosen", () => {
    expect(activeIndex([item("a"), item("c")], "b")).toBe(-1);
    expect(activeIndex([item("a")], null)).toBe(0);
    expect(activeIndex([], null)).toBe(-1);
  });

  it("moves by the arrow keys within the ends, and from no highlight to the first", () => {
    const results = [item("a"), item("b"), item("c")];
    expect(stepActive(results, "a", 1)).toBe("b");
    expect(stepActive(results, "c", 1)).toBe("c");
    expect(stepActive(results, "a", -1)).toBe("a");
    expect(stepActive(results, "gone", 1)).toBe("a");
    expect(stepActive(results, "gone", -1)).toBe("a");
    expect(stepActive([], "a", 1)).toBe("a");
  });
});

describe("confirmations", () => {
  it("ignore a press straight after opening, such as the second click of a double click", () => {
    expect(confirmArmed(1000, 1000 + 120)).toBe(false);
    expect(confirmArmed(1000, 1000 + CONFIRM_GRACE_MS)).toBe(true);
  });

  it("name the issues a bulk close acts on", () => {
    const issues = (n: number) => Array.from({ length: n }, (_, index) => ({ slug: "org/app", number: index + 1 }));
    expect(issueRefs(issues(1))).toBe("org/app#1");
    expect(issueRefs(issues(2))).toBe("org/app#1 and org/app#2");
    expect(issueRefs(issues(3))).toBe("org/app#1, org/app#2 and org/app#3");
    expect(issueRefs(issues(7))).toBe("org/app#1, org/app#2, org/app#3, org/app#4, org/app#5 and 2 more");
  });
});
