import { describe, expect, it } from "vitest";
import { readBarShown } from "./BarSettings";

describe("readBarShown", () => {
  it("shows everything by default and keeps saved choices", () => {
    expect(readBarShown(null).radio).toBe(true);
    const s = readBarShown(JSON.stringify({ radio: false, bogus: false }));
    expect(s.radio).toBe(false);
    expect(s.search).toBe(true);
  });
  it("falls back to everything when the setting is damaged", () => {
    expect(readBarShown("{not json").saved).toBe(true);
  });
});
