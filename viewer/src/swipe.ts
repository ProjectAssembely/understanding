/** Swiping between the board and the sky monitor. A press in the right place starts it: on the
 *  sky above the board (or on the monitor floating there) it can only go up; facing the monitor,
 *  below its screen it can only go down. Once the drag is clearly vertical the camera follows the
 *  finger, and letting go either glides the rest of the way or eases back. */
export const SWIPE = {
  /** px of vertical movement before a drag counts as a swipe (shorter is a click) */
  intent: 8,
  /** a swipe must be this many times more vertical than sideways */
  steep: 1.2,
  /** share of the view's height that drags the camera the whole way up */
  travel: 0.35,
  /** and back down: shorter, since below the monitor there is less room */
  travelDown: 0.15,
  /** let go past this share of the way and the glide finishes */
  commit: 0.15,
  /** or let go moving at least this fast (px per ms) the right way */
  fling: 0.4,
};

export type Rect = { left: number; top: number; right: number; bottom: number };

/** Which way a press at (x, y) may swipe, or null where a drag should turn the board as usual. */
export function zoneOf(x: number, y: number, at: { atMonitor: boolean; boardTop: number; monitor: Rect }): "up" | "down" | null {
  const m = at.monitor;
  if (at.atMonitor) return y > m.bottom ? "down" : null;
  if (y < at.boardTop) return "up";
  if (x >= m.left && x <= m.right && y >= m.top && y <= m.bottom) return "up";
  return null;
}

/** True once a drag of (dx, dy) is clearly a swipe the given way. */
export function isSwipe(dir: "up" | "down", dx: number, dy: number): boolean {
  const along = dir === "up" ? -dy : dy;
  return along >= SWIPE.intent && along >= Math.abs(dx) * SWIPE.steep;
}

/** How far along (0 to 1) a drag of dy pixels has taken the camera. */
export function progressOf(dir: "up" | "down", dy: number, height: number): number {
  const along = dir === "up" ? -dy : dy;
  return Math.max(0, Math.min(1, along / Math.max(1, height * (dir === "up" ? SWIPE.travel : SWIPE.travelDown))));
}

/** On letting go: finish the glide (true) or ease back (false). speed is px per ms, signed by screen y. */
export function settles(dir: "up" | "down", progress: number, speed: number): boolean {
  const along = dir === "up" ? -speed : speed;
  if (along <= -SWIPE.fling) return false;
  return progress >= SWIPE.commit || along >= SWIPE.fling;
}
