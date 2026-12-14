import { describe, expect, it } from "vitest";
import { focusOn, readFocusChoice } from "./focus";

describe("focus", () => {
  it("is on by default only for the Simple level", () => {
    expect(focusOn("", "simple")).toBe(true);
    expect(focusOn("", "familiar")).toBe(false);
    expect(focusOn("", "expert")).toBe(false);
  });
  it("follows the person's own choice once they make one", () => {
    expect(focusOn("off", "simple")).toBe(false);
    expect(focusOn("on", "expert")).toBe(true);
  });
  it("reads only the two saved values", () => {
    expect(readFocusChoice("on")).toBe("on");
    expect(readFocusChoice("yes")).toBe("");
    expect(readFocusChoice(null)).toBe("");
  });
});
