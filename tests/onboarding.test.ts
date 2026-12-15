import { describe, expect, it } from "vitest";
import { DIALOG_ITEMS, searchItems } from "../src/web/components/CommandPalette.tsx";
import { onboardingSeen, STEPS } from "../src/web/components/OnboardingDialog.tsx";
import { releaseDate, whatsNewDays } from "../src/web/components/WhatsNewDialog.tsx";
import { releaseDay, unseenReleases, WHATS_NEW, type WhatsNewRelease } from "../src/web/whatsNew.ts";

describe("onboarding tour", () => {
  it("has pages with distinct, filled-in features", () => {
    const titles = STEPS.flatMap((step) => step.features.map((feature) => feature.title));
    expect(new Set(titles).size).toBe(titles.length);
    for (const step of STEPS) {
      expect(step.features.length).toBeGreaterThan(0);
      for (const feature of step.features) expect(feature.text.length).toBeGreaterThan(0);
    }
  });

  it("is found in the palette by typing", () => {
    expect(searchItems(DIALOG_ITEMS, "tour").map((item) => item.id)).toEqual(["tour"]);
    expect(searchItems(DIALOG_ITEMS, "new").map((item) => item.id)).toEqual(["whats-new"]);
  });

  it("counts as seen when storage cannot be read, so it never nags", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    try {
      expect(onboardingSeen()).toBe(true);
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe("what's new", () => {
  const releases: WhatsNewRelease[] = [
    { id: "2027-02-01", items: [{ title: "c", text: "c" }] },
    { id: "2027-01-01", items: [{ title: "b", text: "b" }] },
    { id: "2026-12-01", items: [{ title: "a", text: "a" }] },
  ];

  it("shows the releases newer than the one seen", () => {
    expect(unseenReleases(releases, "2026-12-01").map((release) => release.id)).toEqual(["2027-02-01", "2027-01-01"]);
    expect(unseenReleases(releases, "2027-02-01")).toEqual([]);
  });

  it("shows only the newest to a browser that never saw any", () => {
    expect(unseenReleases(releases, null).map((release) => release.id)).toEqual(["2027-02-01"]);
  });

  it("shows a newer release on an already-seen day", () => {
    const first = { id: "2027-02-01", items: [] };
    const next = { id: "2027-02-01.2", items: [] };
    expect(unseenReleases([next, first], first.id)).toEqual([next]);
    expect(unseenReleases([next, first], next.id)).toEqual([]);
    expect(unseenReleases([{ ...next, id: "2027-02-01.10" }], "2027-02-01.9")).toHaveLength(1);
  });

  it("keeps its own list newest first, with dated ids and filled-in items", () => {
    for (const [index, release] of WHATS_NEW.entries()) {
      expect(releaseDay(release.id)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(release.id).toMatch(/^\d{4}-\d{2}-\d{2}(\.\d+)?$/);
      expect(release.items.length).toBeGreaterThan(0);
      const older = WHATS_NEW[index + 1];
      if (older) expect(unseenReleases([release, older], older.id)).toEqual([release]);
    }
  });

  it("folds the releases of one day into one timeline entry, new when any of them is", () => {
    const later = { id: "2027-02-01.2", items: [{ title: "d", text: "d" }] };
    const days = whatsNewDays([later, ...releases], new Set([later.id]));
    expect(days.map(({ day, items, fresh }) => [day, items.map((item) => item.title), fresh])).toEqual([
      ["2027-02-01", ["d", "c"], true],
      ["2027-01-01", ["b"], false],
      ["2026-12-01", ["a"], false],
    ]);
  });

  it("writes a release date, or the id when it is not a date", () => {
    expect(releaseDate("2026-12-06")).toMatch(/2026/);
    expect(releaseDate("2026-12-06.2")).toBe(releaseDate("2026-12-06"));
    expect(releaseDate("soon")).toBe("soon");
  });
});
