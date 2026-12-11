import { describe, expect, it } from "vitest";
import { clampBox, defaultBox } from "./winbox";

describe("window box", () => {
  it("starts centred and fits the screen", () => {
    expect(defaultBox(1500, 900)).toEqual({ x: 0, y: 0, w: 1280, h: 852 });
    expect(defaultBox(800, 600)).toEqual({ x: 0, y: 0, w: 752, h: 552 });
  });
  it("keeps a minimum size and never outgrows the screen", () => {
    expect(clampBox({ x: 0, y: 0, w: 100, h: 100 }, 1500, 900)).toMatchObject({ w: 520, h: 320 });
    expect(clampBox({ x: 0, y: 0, w: 5000, h: 5000 }, 1500, 900)).toMatchObject({ w: 1484, h: 884 });
  });
  it("keeps the title bar reachable", () => {
    const b = clampBox({ x: 9999, y: -9999, w: 600, h: 400 }, 1500, 900);
    expect(b.y).toBe(-250); // top edge at the top of the screen
    expect(b.x).toBe((1500 + 600) / 2 - 80); // 80 px still on screen
  });
});
