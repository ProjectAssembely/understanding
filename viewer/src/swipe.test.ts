import { describe, expect, it } from "vitest";
import { isSwipe, progressOf, settles, zoneOf } from "./swipe";

const monitor = { left: 400, top: 120, right: 650, bottom: 260 };

describe("zoneOf", () => {
  it("swipes up from the sky above the board or from the monitor", () => {
    expect(zoneOf(100, 200, { atMonitor: false, boardTop: 350, monitor })).toBe("up");
    expect(zoneOf(500, 380, { atMonitor: false, boardTop: 350, monitor: { ...monitor, bottom: 400 } })).toBe("up");
  });
  it("leaves the board itself for turning the view", () => {
    expect(zoneOf(500, 500, { atMonitor: false, boardTop: 350, monitor })).toBeNull();
  });
  it("swipes down only from below the monitor", () => {
    expect(zoneOf(500, 700, { atMonitor: true, boardTop: 350, monitor: { left: 100, top: 80, right: 900, bottom: 600 } })).toBe("down");
    expect(zoneOf(500, 300, { atMonitor: true, boardTop: 350, monitor: { left: 100, top: 80, right: 900, bottom: 600 } })).toBeNull();
  });
});

describe("drags", () => {
  it("counts a short, steady vertical drag as a swipe", () => {
    expect(isSwipe("up", 2, -10)).toBe(true);
    expect(isSwipe("up", 0, 10)).toBe(false);
    expect(isSwipe("down", 30, 12)).toBe(false);
  });
  it("follows the finger and settles by distance or speed", () => {
    expect(progressOf("up", -315, 900)).toBeCloseTo(1);
    expect(progressOf("up", 50, 900)).toBe(0);
    expect(progressOf("down", 135, 900)).toBeCloseTo(1);
    expect(settles("up", 0.2, 0)).toBe(true);
    expect(settles("up", 0.05, -0.6)).toBe(true);
    expect(settles("up", 0.05, 0)).toBe(false);
    expect(settles("down", 0.5, -0.6)).toBe(false);
  });
});
