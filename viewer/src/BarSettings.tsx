import { type RefObject, useEffect, useRef, useState } from "react";

/** The top bar's features, each of which can be shown or hidden from the settings button. */
export const BAR_FEATURES = [
  { id: "search", label: "Search" },
  { id: "load", label: "Load" },
  { id: "saved", label: "Saved" },
  { id: "radio", label: "Radio" },
  { id: "level", label: "Level" },
  { id: "focus", label: "Focus" },
  { id: "lesson", label: "Lesson" },
  { id: "less", label: "Less / More" },
  { id: "shape", label: "View (shape and look)" },
  { id: "camera", label: "Reset / Top" },
  { id: "theme", label: "Light / dark" },
] as const;
export type BarFeature = (typeof BAR_FEATURES)[number]["id"];
export type BarShown = Record<BarFeature, boolean>;

const KEY = "understanding.bar";

export function readBarShown(raw: string | null): BarShown {
  const all = Object.fromEntries(BAR_FEATURES.map((f) => [f.id, true])) as BarShown;
  try {
    const saved = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    for (const f of BAR_FEATURES) if (typeof saved[f.id] === "boolean") all[f.id] = saved[f.id] as boolean;
  } catch {
    // a damaged setting falls back to showing everything
  }
  return all;
}

/** Which top bar features are shown, remembered in this browser. */
export function useBarShown(): [BarShown, (id: BarFeature, on: boolean) => void] {
  const [shown, setShown] = useState<BarShown>(() => readBarShown(localStorage.getItem(KEY)));
  const set = (id: BarFeature, on: boolean) =>
    setShown((s) => {
      const next = { ...s, [id]: on };
      localStorage.setItem(KEY, JSON.stringify(next));
      return next;
    });
  return [shown, set];
}

/** A small pop-up from the top bar: open state, and a box that closes it on a click outside it
 *  or on Escape. */
export function usePopover(): [boolean, (open: boolean) => void, RefObject<HTMLDivElement | null>] {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  return [open, setOpen, box];
}

/** A gear at the end of the top bar: a small panel of switches, one per feature. */
export function BarSettings({ shown, onChange }: { shown: BarShown; onChange: (id: BarFeature, on: boolean) => void }) {
  const [open, setOpen, box] = usePopover();
  return (
    <div className="bar-settings" ref={box}>
      <button className={`icon round${open ? " on" : ""}`} onClick={() => setOpen(!open)} title="Choose what the top bar shows" aria-label="Top bar settings" aria-expanded={open}>
        <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden>
          <path d="M10 6.6a3.4 3.4 0 1 0 0 6.8a3.4 3.4 0 1 0 0-6.8Z M8.6 1.5h2.8l.5 2.3l1.6.9l2.2-.8l1.4 2.4l-1.7 1.6v1.9l1.7 1.6l-1.4 2.4l-2.2-.8l-1.6.9l-.5 2.3H8.6l-.5-2.3l-1.6-.9l-2.2.8l-1.4-2.4l1.7-1.6V8.1L2.9 6.5l1.4-2.4l2.2.8l1.6-.9Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="bar-settings-pop" role="dialog" aria-label="Top bar settings">
          <p className="bar-settings-title">Show in the top bar</p>
          {BAR_FEATURES.map((f) => (
            <label key={f.id} className="switch-row">
              <span>{f.label}</span>
              <button
                role="switch"
                aria-checked={shown[f.id]}
                className={`switch${shown[f.id] ? " on" : ""}`}
                onClick={() => onChange(f.id, !shown[f.id])}
              >
                <span className="knob" />
              </button>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
