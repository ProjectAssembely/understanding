// The lesson: the tour's story on a plain dark board, one idea per slide, drawn stroke by stroke
// (lesson.ts says what to draw). The map, sky and sound are put away while it is open, and the
// words come only after the drawing, so the eye has one thing to follow at a time.
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { CityMap } from "./city";
import { cloudPath, drawSteps, drawingFor, H, W, type Dot, type Link } from "./lesson";
import { LevelContext } from "./level";
import type { Index } from "./model";
import { Rich } from "./Rich";
import { buildTour, guessReply } from "./tour";
import { GUESS_KEY, guessingSaved } from "./Tour";

/** Seconds between one stroke and the next. */
const STEP = 0.55;
const at = (s: number): CSSProperties => ({ ["--d" as string]: `${(s * STEP).toFixed(2)}s` });

function DotView({ d }: { d: Dot }) {
  const cls = `stroke ${d.tone}`;
  return (
    <g>
      {d.shape === "cloud" ? (
        <path d={cloudPath(d.x, d.y, d.r)} pathLength={1} className={cls} style={at(d.step)} />
      ) : (
        <>
          {d.tone === "now" && <circle cx={d.x} cy={d.y} r={d.r} className="fill" style={at(d.step)} />}
          <circle cx={d.x} cy={d.y} r={d.r} pathLength={1} className={cls} style={at(d.step)} transform={`rotate(-90 ${d.x} ${d.y})`} />
        </>
      )}
      <text x={d.x} y={d.y + d.r + (d.shape === "cloud" ? 4 : 24)} className={`label ${d.tone}`} style={at(d.step + 0.8)}>
        {d.label}
      </text>
      {d.sub && (
        <text x={d.x} y={d.y + d.r + (d.shape === "cloud" ? 24 : 44)} className={`sub ${d.tone}`} style={at(d.step + 1)}>
          {d.sub}
        </text>
      )}
    </g>
  );
}

function LinkView({ l, pulse }: { l: Link; pulse: boolean }) {
  return (
    <g>
      <path d={l.d} pathLength={1} className={`stroke line ${l.tone}`} style={at(l.step)} />
      <path d={l.head} className={`head ${l.tone}`} style={at(l.step + 0.8)} />
      {pulse && l.tone === "now" && (
        // the work itself, travelling down the new road
        <circle r={5} className="pulse" style={at(l.step + 2)}>
          <animateMotion dur="2.6s" repeatCount="indefinite" path={l.d} />
        </circle>
      )}
    </g>
  );
}

export function Lesson({ index, map, start = 0, onClose, onMap }: { index: Index; map: CityMap; start?: number; onClose: () => void; onMap: (stop: number) => void }) {
  const stops = useMemo(() => buildTour(index, map, "board"), [index, map]);
  const [i, setI] = useState(() => Math.min(start, Math.max(0, stops.length - 1)));
  const stop = stops[i];
  const drawing = useMemo(() => (stop ? drawingFor(index, map, stops, i) : { dots: [], links: [] }), [index, map, stops, i, stop]);
  const level = useContext(LevelContext);
  const [guessing, setGuessing] = useState(() => level !== "expert" && guessingSaved());
  const [picks, setPicks] = useState<Record<number, string | null>>({});
  const g = guessing ? stop?.guess : undefined;
  const next = () => (i < stops.length - 1 ? setI(i + 1) : onClose());
  const back = () => i > 0 && setI(i - 1);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    root.current?.focus();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") next();
      if (e.key === "ArrowLeft") back();
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  if (!stop) return null;
  // the words wait for the drawing
  const wordsAt = drawSteps(drawing) + 0.6;
  const paras = stop.text.split("\n\n");
  const reply = g && i in picks ? guessReply(index, g, picks[i]) : null;
  const name = (id: string) => index.byId.get(id)?.name ?? id;
  const pulse = stop.role === "step" || stop.role === "start" || stop.role === "outside";
  return (
    <div className="lesson" role="dialog" aria-label="Lesson" ref={root} tabIndex={-1}>
      <div className="lesson-top">
        <span className="lesson-chapter">{stop.chapter}</span>
        <button className="lesson-link" onClick={() => onMap(i)} title="Close the lesson and show this stop on the map">
          See it on the map
        </button>
        <button className="lesson-link" onClick={onClose} title="Back to the map (Esc)">
          ✕ Close
        </button>
      </div>
      <div className="lesson-body" key={i}>
        <svg className="lesson-board" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Drawing: ${drawing.dots.map((d) => d.label).join(", ")}`}>
          <defs>
            {/* a slight wobble, so the lines look drawn by hand rather than ruled */}
            <filter id="chalk" x="-5%" y="-5%" width="110%" height="110%">
              <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="1" seed="4" />
              <feDisplacementMap in="SourceGraphic" scale="1.8" />
            </filter>
          </defs>
          <g filter="url(#chalk)">
            {drawing.links.map((l) => <LinkView key={`${l.from}>${l.to}`} l={l} pulse={pulse} />)}
            {drawing.dots.map((d) => <DotView key={d.id} d={d} />)}
          </g>
        </svg>
        <div className="lesson-words">
          <h2 className="lesson-title" style={at(wordsAt - 0.6)}>{stop.title}</h2>
          {paras.map((p, k) => (
            <p key={k} style={at(wordsAt + k * 1.2)}>
              <Rich text={p} />
            </p>
          ))}
          {g && (
            <div className="lesson-guess" style={at(wordsAt + paras.length * 1.2)} aria-live="polite">
              {!reply ? (
                <>
                  <p className="q">Before you go on: where do you think the work goes next?</p>
                  <div className="chips">
                    {g.options.map((id) => (
                      <button key={id} onClick={() => setPicks((p) => ({ ...p, [i]: id }))}>
                        {name(id)}
                      </button>
                    ))}
                    <button className="plain" onClick={() => setPicks((p) => ({ ...p, [i]: null }))}>
                      Just show me
                    </button>
                  </div>
                  <button
                    className="lesson-link small"
                    onClick={() => {
                      setGuessing(false);
                      try {
                        localStorage.setItem(GUESS_KEY, "off");
                      } catch {
                        /* this visit only */
                      }
                    }}
                  >
                    Don't ask me to guess
                  </button>
                </>
              ) : (
                <p className={`a${reply.right ? " right" : ""}`}>
                  <Rich text={reply.text} /> Press Next to see it drawn.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="lesson-nav">
        <button className="lesson-link" disabled={i === 0} onClick={back}>
          ← Back
        </button>
        <div className="lesson-dots" aria-label={`Slide ${i + 1} of ${stops.length}`}>
          {stops.map((_, k) => (
            <button key={k} className={k === i ? "on" : k < i ? "seen" : ""} onClick={() => setI(k)} aria-label={`Slide ${k + 1}`} />
          ))}
        </div>
        <button className="lesson-next" onClick={next}>
          {i < stops.length - 1 ? "Next →" : "Back to the map"}
        </button>
      </div>
    </div>
  );
}
