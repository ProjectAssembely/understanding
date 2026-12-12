/** A deliberate vertical flick: long, fast and mostly straight up or down. Slow drags (orbiting the
 *  board, selecting text on the monitor) never count, so looking up or down can't happen by accident. */
export const SWIPE = { minShare: 0.28, maxMs: 450, straight: 2.5 };

export function swipeOf(dx: number, dy: number, ms: number, height: number): "up" | "down" | null {
  if (ms > SWIPE.maxMs) return null;
  if (Math.abs(dy) < height * SWIPE.minShare) return null;
  if (Math.abs(dy) < Math.abs(dx) * SWIPE.straight) return null;
  return dy < 0 ? "up" : "down";
}

const CONTROLS = "input, textarea, select, button, a, label, form";

/** Watches the map (the scene and its signs, or the monitor's screen) for a flick and reports its direction. */
export function watchSwipes(root: HTMLElement, onSwipe: (dir: "up" | "down") => void): () => void {
  let start: { x: number; y: number; t: number; id: number } | null = null;
  const down = (e: PointerEvent) => {
    const t = e.target as HTMLElement | null;
    const onMap = !!t?.closest(".scene, .monitor-screen");
    if (e.button !== 0 || !e.isPrimary || !onMap || t?.closest(CONTROLS)) {
      start = null;
      return;
    }
    start = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId };
  };
  const up = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dir = swipeOf(e.clientX - start.x, e.clientY - start.y, performance.now() - start.t, root.clientHeight || window.innerHeight);
    start = null;
    if (dir) onSwipe(dir);
  };
  const cancel = () => (start = null);
  root.addEventListener("pointerdown", down, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", cancel, true);
  return () => {
    root.removeEventListener("pointerdown", down, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", cancel, true);
  };
}
