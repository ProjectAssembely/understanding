import { usePopover } from "./BarSettings";
import { LOOKS, type LookName } from "./looks";
import type { Shape } from "./theme";

/** "View" in the top bar: the map's shape (flat board or globe) at the top, then its look. */
export function ViewMenu({ shape, onShape, look, onLook }: { shape: Shape; onShape: (s: Shape) => void; look: LookName; onLook: (l: LookName) => void }) {
  const [open, setOpen, box] = usePopover();
  return (
    <div className="view-menu" ref={box}>
      <button className={`view-btn${open ? " on" : ""}`} onClick={() => setOpen(!open)} title="The map's shape and look" aria-haspopup="true" aria-expanded={open}>
        View
        <svg viewBox="0 0 10 6" width="9" height="6" aria-hidden>
          <path d="M1 1l4 4l4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="bar-settings-pop view-pop" role="dialog" aria-label="View">
          <div className="seg view-shape" role="group" aria-label="Map shape">
            <button className={shape === "flat" ? "on" : ""} onClick={() => onShape("flat")}>Flat</button>
            <button className={shape === "sphere" ? "on" : ""} onClick={() => onShape("sphere")}>Sphere</button>
          </div>
          <p className="bar-settings-title">Look</p>
          <div role="radiogroup" aria-label="Look">
            {LOOKS.map((l) => (
              <button key={l.id} role="radio" aria-checked={look === l.id} className={`look-row${look === l.id ? " on" : ""}`} onClick={() => onLook(l.id)}>
                <span className="look-dot" aria-hidden />
                <span className="look-text">
                  <span>{l.label}</span>
                  <span className="look-hint">{l.hint}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
