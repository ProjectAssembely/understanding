import { describe, expect, it } from "vitest";
import { kidWords } from "./kid";

describe("kidWords", () => {
  it("uses short plain words for Python words", () => {
    expect(kidWords("return", "Python keyword")).toBe("Give the answer back.");
    expect(kidWords("for", "Python keyword").split(" ").length).toBeLessThan(8);
  });
  it("falls back on what the name is", () => {
    expect(kidWords("total", "a local name")).toMatch(/box/);
    expect(kidWords("Store", "this class", "class")).toMatch(/plan/);
  });
});
