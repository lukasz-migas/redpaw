import { describe, expect, it } from "vitest";
import { searchItems, TOUR_ITEM } from "../src/web/components/CommandPalette.tsx";
import { onboardingSeen, STEPS } from "../src/web/components/OnboardingDialog.tsx";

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
    expect(searchItems([TOUR_ITEM], "welcome")).toEqual([TOUR_ITEM]);
    expect(searchItems([TOUR_ITEM], "tour")).toEqual([TOUR_ITEM]);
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
