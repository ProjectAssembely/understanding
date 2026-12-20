// The tour card: one stop at a time, with the map flying to each. Questions asked on the way
// stay on the card from stop to stop, and each new question is sent with the story so far and
// the earlier answers, so the AI can follow on instead of starting over.
import { useContext, useEffect, useRef, useState } from "react";
import { AnswerView, askQuestion, type Answer } from "./Ask";
import { KeyBox } from "./Breakdown";
import { LevelContext } from "./level";
import { isLive, NeedKey, OverBudget, type Turn } from "./live";
import type { Index } from "./model";
import { Rich } from "./Rich";
import { guessReply, storySoFar, type Guess, type Stop } from "./tour";

export const GUESS_KEY = "understanding.guess";
export const guessingSaved = () => {
  try {
    return localStorage.getItem(GUESS_KEY) !== "off";
  } catch {
    return true;
  }
};

/** "Where does the work go next?": pick a place on the card or click a building on the map, then
 *  see the answer and why. Never graded, always skippable. */
function GuessBox({
  index,
  g,
  picked,
  onPick,
  onStop,
}: {
  index: Index;
  g: Guess;
  picked: string | null | undefined;
  onPick: (id: string | null) => void;
  onStop: () => void;
}) {
  const name = (id: string) => index.byId.get(id)?.name ?? id;
  const reply = picked === undefined ? null : guessReply(index, g, picked);
  return (
    <div className={`tour-guess${reply ? (reply.right ? " right" : " wrong") : ""}`} aria-live="polite">
      {!reply ? (
        <>
          <p className="q">Before you go on: where do you think the work goes next? Pick one, or click a building on the map.</p>
          <div className="chips">
            {g.options.map((id) => (
              <button key={id} onClick={() => onPick(id)}>
                {name(id)}
              </button>
            ))}
          </div>
          <div className="guess-foot">
            <button className="link small" onClick={() => onPick(null)}>Just show me</button>
            <button className="link small muted" onClick={onStop} title="You can turn guessing back on from any tour">Don't ask me to guess</button>
          </div>
        </>
      ) : (
        <p className="a">
          <Rich text={reply.text} /> Press Next to go there.
        </p>
      )}
    </div>
  );
}

interface Talk {
  /** The stop it was asked at. */
  stop: number;
  q: string;
  a: Answer;
  /** Where and with what history it was asked, so "Simpler" asks the same thing again. */
  id?: string;
  history: Turn[];
}

function TourAsk({ index, stops, at, onGo }: { index: Index; stops: Stop[]; at: number; onGo: (id: string) => void }) {
  const level = useContext(LevelContext);
  const [talk, setTalk] = useState<Talk[]>([]);
  const [q, setQ] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "key" | string>("idle");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [talk.length]);
  if (!isLive) return <p className="ask-off muted small">To ask questions, open the map with <code>understanding serve</code>.</p>;
  const stop = stops[at];
  const go = () => {
    const text = q.trim();
    if (!text) return;
    setState("busy");
    const id = stop.at !== "home" && stop.at?.kind === "node" ? stop.at.id : undefined;
    const history = talk.slice(-6).map((t) => ({ q: t.q, a: t.a.answer }));
    askQuestion(text, level, id, undefined, { story: storySoFar(stops, at), history })
      .then((a) => {
        setTalk((t) => [...t, { stop: at, q: text, a, id, history }]);
        setQ("");
        setState("idle");
      })
      .catch((e) => setState(e instanceof NeedKey ? "key" : e instanceof OverBudget ? e.message : String(e.message ?? e)));
  };
  return (
    <div className="ask tour-ask">
      {talk.length > 0 && (
        <div className="tour-talk" aria-label="Your questions on this tour">
          {talk.map((t, i) => (
            <div key={i} className={`turn${t.stop === at ? "" : " earlier"}`}>
              <div className="you">
                {t.stop !== at && <span className="where">at {stops[t.stop]?.title}</span>}
                {t.q}
              </div>
              <AnswerView
                index={index}
                a={t.a}
                onGo={onGo}
                level={level}
                again={(l) => askQuestion(t.q, l, t.id, undefined, { story: storySoFar(stops, t.stop), history: t.history })}
              />
            </div>
          ))}
          <div ref={end} />
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <input
          value={q}
          maxLength={300}
          placeholder={talk.length ? "Ask a follow-up, or anything else…" : `Ask about ${stop.at === "home" ? "this repo" : stop.title}…`}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Your question"
        />
        <button className="sunk" disabled={state === "busy" || !q.trim()}>{state === "busy" ? "Thinking…" : "Ask"}</button>
      </form>
      {state === "key" && <KeyBox onDone={go} />}
      {state !== "idle" && state !== "busy" && state !== "key" && <p className="muted small">{state}</p>}
    </div>
  );
}

export function TourCard({
  index,
  stops,
  at,
  onAt,
  onClose,
  onGo,
  onFullScreen,
  mapPick,
  same = (a, b) => a === b,
}: {
  index: Index;
  stops: Stop[];
  at: number;
  onAt: (i: number) => void;
  onClose: () => void;
  onGo: (id: string) => void;
  /** Show this stop on the plain, full-screen board instead (the lesson). */
  onFullScreen?: (at: number) => void;
  /** The last building clicked on the map while the tour runs (n counts clicks). */
  mapPick?: { id: string; n: number } | null;
  /** Do two places stand for the same building on the map? */
  same?: (a: string, b: string) => boolean;
}) {
  const stop = stops[at];
  const level = useContext(LevelContext);
  // guessing helps people learning the code; experts skip it (help they don't need slows them)
  const [guessing, setGuessing] = useState(() => level !== "expert" && guessingSaved());
  const [picks, setPicks] = useState<Record<number, string | null>>({});
  const g = guessing ? stop?.guess : undefined;
  const pick = (id: string | null) => {
    if (!g || at in picks) return;
    // a click on the answer's building counts as the answer
    const chosen = id !== null && id !== g.answer && same(id, g.answer) ? g.answer : id;
    setPicks((p) => ({ ...p, [at]: chosen }));
  };
  const seenPick = useRef(mapPick?.n ?? 0);
  useEffect(() => {
    if (!mapPick || mapPick.n === seenPick.current) return;
    seenPick.current = mapPick.n;
    if (g && !(at in picks) && mapPick.id !== g.from) pick(mapPick.id);
  }, [mapPick?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  const stopGuessing = () => {
    setGuessing(false);
    try {
      localStorage.setItem(GUESS_KEY, "off");
    } catch {
      /* this visit only */
    }
  };
  const textRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    textRef.current?.scrollTo({ top: 0 });
  }, [at]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest("input, textarea")) return;
      if (e.key === "ArrowRight" && at < stops.length - 1) onAt(at + 1);
      if (e.key === "ArrowLeft" && at > 0) onAt(at - 1);
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [at, stops.length, onAt, onClose]);
  if (!stop) return null;
  return (
    <div className="tour" role="dialog" aria-label="Guided tour">
      <div className="tour-chapter">{stop.chapter}</div>
      <div className="tour-head">
        <span className="tour-step">{at + 1} / {stops.length}</span>
        <b>{stop.title}</b>
        {onFullScreen && (
          <button className="icon" onClick={() => onFullScreen(at)} aria-label="Full screen" title="Full screen: the map put away, the story drawn on a plain board">
            ⛶
          </button>
        )}
        <button className="icon" onClick={onClose} aria-label="End the tour" title="End the tour (Esc)">✕</button>
      </div>
      <div className="tour-text" ref={textRef}>
        {stop.text.split("\n\n").map((p, i) => (
          <p key={i}>
            <Rich text={p} />
          </p>
        ))}
      </div>
      {g && <GuessBox index={index} g={g} picked={at in picks ? picks[at] : undefined} onPick={pick} onStop={stopGuessing} />}
      <TourAsk index={index} stops={stops} at={at} onGo={onGo} />
      <div className="tour-actions">
        <button className="link small" disabled={at === 0} onClick={() => onAt(at - 1)}>← Back</button>
        <div className="tour-dots" aria-hidden>
          {stops.map((_, i) => <span key={i} className={i === at ? "on" : ""} />)}
        </div>
        {at < stops.length - 1 ? (
          <button className="save-btn" onClick={() => onAt(at + 1)}>Next →</button>
        ) : (
          <button className="save-btn" onClick={onClose}>Done</button>
        )}
      </div>
    </div>
  );
}
