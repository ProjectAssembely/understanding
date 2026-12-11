// A window the reader can move (drag its title bar) and resize (drag its corner). Where it sits
// and how big it is are kept in this browser, so it opens the same way next time.
import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";

export interface Box {
  x: number; // offset from the centred spot, px
  y: number;
  w: number;
  h: number;
}

const MIN_W = 520;
const MIN_H = 320;

/** Keep the box at least the minimum size, no bigger than the screen, and its title bar reachable. */
export function clampBox(b: Box, vw: number, vh: number): Box {
  const w = Math.round(Math.min(Math.max(b.w, MIN_W), vw - 16));
  const h = Math.round(Math.min(Math.max(b.h, MIN_H), vh - 16));
  // the window is centred, so x and y move its centre; keep 80 px of it on screen sideways and
  // the whole title bar inside the top and bottom edges
  const maxX = (vw + w) / 2 - 80;
  const minY = -(vh - h) / 2;
  const maxY = (vh + h) / 2 - 60;
  return {
    w,
    h,
    x: Math.round(Math.min(Math.max(b.x, -maxX), maxX)),
    y: Math.round(Math.min(Math.max(b.y, minY), maxY)),
  };
}

export function defaultBox(vw: number, vh: number): Box {
  return { x: 0, y: 0, w: Math.min(1280, vw - 48), h: Math.min(860, vh - 48) };
}

function load(key: string): Box | null {
  try {
    const b = JSON.parse(localStorage.getItem(key) ?? "null");
    return b && [b.x, b.y, b.w, b.h].every((v) => typeof v === "number" && Number.isFinite(v)) ? b : null;
  } catch {
    return null;
  }
}

export function useWindowBox(key: string) {
  const view = () => [window.innerWidth, window.innerHeight] as const;
  const [box, setBox] = useState<Box>(() => clampBox(load(key) ?? defaultBox(...view()), ...view()));
  const now = useRef(box);
  now.current = box;
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(box));
    } catch {
      /* kept for this visit only */
    }
  }, [key, box]);
  useEffect(() => {
    const fit = () => setBox((b) => clampBox(b, ...view()));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  const drag = useCallback(
    (mode: "move" | "size") => (e: RPointerEvent) => {
      if (e.button !== 0) return;
      // a press on a button or link in the title bar keeps doing what it does
      if (mode === "move" && (e.target as HTMLElement).closest("button, a, input, select")) return;
      e.preventDefault();
      const start = { px: e.clientX, py: e.clientY };
      const from = now.current;
      let moved = false;
      const onMove = (ev: PointerEvent) => {
        moved = true;
        const dx = ev.clientX - start.px;
        const dy = ev.clientY - start.py;
        const next =
          mode === "move"
            ? { ...from, x: from.x + dx, y: from.y + dy }
            : // the window stays centred on its offset, so growing by d moves each edge d/2:
              // shift the centre by d/2 to keep the top-left corner where it was
              { w: from.w + dx, h: from.h + dy, x: from.x + dx / 2, y: from.y + dy / 2 };
        setBox(clampBox(next, ...view()));
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("dragging-win");
        // a drag that ends outside the window must not count as a click on the backdrop (which closes it)
        if (moved) {
          const eat = (ev: MouseEvent) => ev.stopPropagation();
          window.addEventListener("click", eat, { capture: true, once: true });
          window.setTimeout(() => window.removeEventListener("click", eat, { capture: true }), 0);
        }
      };
      document.body.classList.add("dragging-win");
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [],
  );
  const reset = () => setBox(defaultBox(...view()));
  return { box, onMoveStart: drag("move"), onSizeStart: drag("size"), reset };
}
