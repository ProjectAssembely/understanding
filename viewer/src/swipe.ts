/** Scrolling between the board and the sky monitor. Over the sky above the board (or over the
 *  monitor floating there) a scroll up glides up to it; facing the monitor, a scroll down anywhere
 *  glides back. A scroll is a signal: once enough of it goes the right way, the camera makes one
 *  calm glide on its own. */
export const SWIPE = {
  /** px of scrolling the right way that count */
  wheel: 40,
  /** ms after a glide ends before another scroll counts (lets a trackpad's coasting die) */
  rest: 450,
};

export type Rect = { left: number; top: number; right: number; bottom: number };

/** Which way a scroll at (x, y) may glide, or null where the wheel should zoom the board as usual. */
export function zoneOf(x: number, y: number, at: { atMonitor: boolean; boardTop: number; monitor: Rect }): "up" | "down" | null {
  const m = at.monitor;
  if (at.atMonitor) return "down";
  if (y < at.boardTop) return "up";
  if (x >= m.left && x <= m.right && y >= m.top && y <= m.bottom) return "up";
  return null;
}
