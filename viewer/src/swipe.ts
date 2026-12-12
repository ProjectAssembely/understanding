/** Swiping between the board and the sky monitor. A press in the right place starts it: on the
 *  sky above the board (or on the monitor floating there) it can only go up; facing the monitor,
 *  anywhere on the view it can only go down. A swipe is a signal, not a handle: once a drag is
 *  clearly vertical by a short way, the camera glides there on its own. */
export const SWIPE = {
  /** px of movement the right way before a drag can count (shorter is a click) */
  intent: 8,
  /** a swipe must be this many times more vertical than sideways */
  steep: 1.2,
  /** and must have gone this share of the view's height (or `intent`, if more) */
  trigger: 0.04,
  /** px of scrolling the right way that count as a swipe */
  wheel: 40,
  /** ms after a glide ends before another swipe or scroll counts (lets a trackpad's coasting die) */
  rest: 450,
};

export type Rect = { left: number; top: number; right: number; bottom: number };

/** Which way a press at (x, y) may swipe, or null where a drag should turn the board as usual. */
export function zoneOf(x: number, y: number, at: { atMonitor: boolean; boardTop: number; monitor: Rect }): "up" | "down" | null {
  const m = at.monitor;
  if (at.atMonitor) return "down";
  if (y < at.boardTop) return "up";
  if (x >= m.left && x <= m.right && y >= m.top && y <= m.bottom) return "up";
  return null;
}

/** True once a drag of (dx, dy) is clearly a swipe the given way, in a view `height` px tall. */
export function isSwipe(dir: "up" | "down", dx: number, dy: number, height = 0): boolean {
  const along = dir === "up" ? -dy : dy;
  return along >= Math.max(SWIPE.intent, height * SWIPE.trigger) && along >= Math.abs(dx) * SWIPE.steep;
}
