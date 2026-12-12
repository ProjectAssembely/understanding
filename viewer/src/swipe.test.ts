import { describe, expect, it } from "vitest";
import { isSwipe, zoneOf } from "./swipe";

const monitor = { left: 400, top: 120, right: 650, bottom: 260 };

describe("zoneOf", () => {
  it("swipes up from the sky above the board or from the monitor", () => {
    expect(zoneOf(100, 200, { atMonitor: false, boardTop: 350, monitor })).toBe("up");
    expect(zoneOf(500, 380, { atMonitor: false, boardTop: 350, monitor: { ...monitor, bottom: 400 } })).toBe("up");
  });
  it("leaves the board itself for turning the view", () => {
    expect(zoneOf(500, 500, { atMonitor: false, boardTop: 350, monitor })).toBeNull();
  });
  it("swipes down from anywhere while facing the monitor", () => {
    const big = { left: 100, top: 80, right: 900, bottom: 600 };
    expect(zoneOf(500, 700, { atMonitor: true, boardTop: 350, monitor: big })).toBe("down");
    expect(zoneOf(500, 300, { atMonitor: true, boardTop: 350, monitor: big })).toBe("down");
  });
});

describe("isSwipe", () => {
  it("needs a short, clearly vertical drag the right way", () => {
    expect(isSwipe("up", 2, -10)).toBe(true);
    expect(isSwipe("up", 0, 10)).toBe(false);
    expect(isSwipe("down", 30, 12)).toBe(false);
  });
  it("scales the distance to the view's height", () => {
    expect(isSwipe("up", 0, -20, 900)).toBe(false);
    expect(isSwipe("up", 0, -40, 900)).toBe(true);
  });
});
