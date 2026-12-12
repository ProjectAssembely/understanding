import { describe, expect, it } from "vitest";
import { swipeOf } from "./swipe";

describe("swipeOf", () => {
  it("reads a fast, long, straight flick", () => {
    expect(swipeOf(10, -400, 250, 900)).toBe("up");
    expect(swipeOf(-20, 380, 300, 900)).toBe("down");
  });
  it("ignores slow drags, short ones and slanted ones", () => {
    expect(swipeOf(0, -400, 900, 900)).toBeNull();
    expect(swipeOf(0, 120, 200, 900)).toBeNull();
    expect(swipeOf(300, 400, 200, 900)).toBeNull();
  });
});
