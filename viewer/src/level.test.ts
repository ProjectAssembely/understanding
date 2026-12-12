import { beforeEach, describe, expect, it } from "vitest";
import { explanationFor, keepExplanation, savedLevel, simpler, storeLevel } from "./level";
import type { Analysis, Explanation } from "./types";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
});

describe("reader level", () => {
  it("reads the old names as the new ones", () => {
    expect(savedLevel()).toBe("familiar");
    store.set("understanding.level", "beginner");
    expect(savedLevel()).toBe("simple");
    store.set("understanding.level", "standard");
    expect(savedLevel()).toBe("familiar");
    storeLevel("expert");
    expect(savedLevel()).toBe("expert");
  });

  it("keeps each level's explanation apart; only familiar goes in the analysis", () => {
    const a = { explanations: {} } as unknown as Analysis;
    const e = (s: string) => ({ summary: s }) as unknown as Explanation;
    keepExplanation(a, "m:f", "familiar", e("usual"));
    keepExplanation(a, "m:f", "simple", e("plain"));
    expect(explanationFor(a, "m:f", "familiar")?.summary).toBe("usual");
    expect(explanationFor(a, "m:f", "simple")?.summary).toBe("plain");
    expect(explanationFor(a, "m:f", "expert")).toBeUndefined();
    expect(Object.keys(a.explanations ?? {})).toEqual(["m:f"]);
  });
});

describe("simpler", () => {
  it("steps one level plainer and stops at simple", () => {
    expect(simpler("expert")).toBe("familiar");
    expect(simpler("familiar")).toBe("simple");
    expect(simpler("simple")).toBeNull();
  });
});
