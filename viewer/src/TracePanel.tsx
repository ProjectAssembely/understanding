// Watch a call: play a recorded run hop by hop, and list where its time went.
import { useEffect, useMemo, useRef, useState } from "react";
import type { CityMap } from "./city";
import type { Index } from "./model";
import { dwell, fmtTime, ownTimes, traceView } from "./trace";

const SPEEDS = [0.5, 1, 2, 4];
const MAX_ROWS = 500;

interface Props {
  index: Index;
  map: CityMap;
  step: number | null;
  onStep: (i: number | null) => void;
  onGo: (id: string) => void;
  /** Show the full list (nothing else is selected). */
  full: boolean;
}

export function TracePanel({ index, map, step, onStep, onGo, full }: Props) {
  const trace = index.analysis.trace;
  const view = useMemo(() => traceView(trace, map), [trace, map]);
  const own = useMemo(() => (trace ? ownTimes(trace) : []), [trace]);
  const depth = useMemo(() => {
    const d: number[] = [];
    trace?.calls.forEach((c, i) => (d[i] = c.parent != null && c.parent < i ? d[c.parent] + 1 : 0));
    return d;
  }, [trace]);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const listRef = useRef<HTMLOListElement>(null);

  const steps = view?.steps ?? [];
  const cur = step != null ? steps[step] : undefined;
  const call = cur && trace ? trace.calls[cur.call] : undefined;

  // playback: linger on each call a little longer when it took longer
  useEffect(() => {
    if (!playing || !trace) return;
    const at = step ?? -1;
    if (at + 1 >= steps.length) {
      setPlaying(false);
      return;
    }
    const wait = at < 0 ? 200 : dwell(trace.calls[steps[at].call].dt ?? 0, speed);
    const t = window.setTimeout(() => onStep(at + 1), wait);
    return () => window.clearTimeout(t);
  }, [playing, step, speed, steps, trace, onStep]);

  useEffect(() => {
    if (step == null) return;
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [step]);

  if (!trace || !view) return null;
  const name = (id: string | null, fallback: string) => (id && index.byId.get(id)?.name) || fallback;
  const placeName = (place: string) => index.byId.get(place)?.name ?? map.cityById.get(place)?.name ?? place;
  const slowest = [...view.own].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const go = (place: string) => (index.byId.has(place) ? onGo(place) : undefined);
  const move = (d: number) => {
    setPlaying(false);
    const next = Math.max(0, Math.min(steps.length - 1, (step ?? -1) + d));
    onStep(next);
  };

  return (
    <section className="trace">
      <div className="facts-label">Run</div>
      <p className="mono small">{trace.command.join(" ")}</p>
      <p className="muted">
        {trace.outcome} in {fmtTime(trace.duration_us)} · {trace.calls.length} calls
        {trace.dropped ? ` (and ${trace.dropped} more not kept)` : ""}
      </p>

      <div className="player" role="group" aria-label="Play the run">
        <button className="icon" title="Back to the start" aria-label="Back to the start" onClick={() => { setPlaying(false); onStep(null); }}>⏮</button>
        <button className="icon" title="Previous call" aria-label="Previous call" onClick={() => move(-1)}>◀</button>
        <button
          className="play"
          title={playing ? "Pause" : "Play the run, one call at a time"}
          aria-label={playing ? "Pause" : "Play"}
          onClick={() => {
            if (!playing && step != null && step >= steps.length - 1) onStep(null);
            setPlaying(!playing);
          }}
        >
          {playing ? "❚❚" : "▶"}
        </button>
        <button className="icon" title="Next call" aria-label="Next call" onClick={() => move(1)}>▶</button>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Speed">
          {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
        </select>
        <span className="muted small">{step != null ? step + 1 : 0} / {steps.length}</span>
      </div>

      {call && cur && (
        <div className={`now${call.error ? " failed" : ""}${call.open ? " open" : ""}`}>
          <button className="link" onClick={() => go(cur.place)}>{name(call.node, call.name)}</button>
          {cur.from && <span className="muted small"> from {placeName(cur.from)}</span>}
          <div className="mono small">({call.args})</div>
          {call.error ? (
            <div className="small">raised {call.error}</div>
          ) : call.open ? (
            <div className="small">still running when the program stopped</div>
          ) : call.yielded !== undefined ? (
            <div className="small mono">yielded {call.yielded}</div>
          ) : call.result !== undefined ? (
            <div className="small mono">returned {call.result}</div>
          ) : null}
          <div className="muted small">
            took {fmtTime(call.dt ?? 0)}, {fmtTime(own[cur.call])} of it in its own code · at {fmtTime(call.t)}
          </div>
        </div>
      )}

      {full && (
        <>
          <div className="facts-label">Where the time went</div>
          <ul>
            {slowest.map(([place, us]) => (
              <li key={place}>
                <button className="link" onClick={() => go(place)}>{placeName(place)}</button>
                <span className="muted small"> {fmtTime(us)} · ran {view.runs.get(place)}×</span>
              </li>
            ))}
          </ul>
          {view.errors.size > 0 && (
            <>
              <div className="facts-label">Errors passed through</div>
              <ul>{[...view.errors].map((p) => <li key={p}><button className="link" onClick={() => go(p)}>{placeName(p)}</button></li>)}</ul>
            </>
          )}
          {view.open.size > 0 && (
            <>
              <div className="facts-label">Still running at the end</div>
              <ul>{[...view.open].map((p) => <li key={p}><button className="link" onClick={() => go(p)}>{placeName(p)}</button></li>)}</ul>
            </>
          )}
          <div className="facts-label">Every call, in order</div>
          <ol className="calls" ref={listRef}>
            {steps.slice(0, MAX_ROWS).map((s, i) => {
              const c = trace.calls[s.call];
              return (
                <li key={s.call} className={`${i === step ? "on" : ""}${c.error ? " failed" : ""}${c.open ? " open" : ""}`} style={{ paddingLeft: 6 + Math.min(10, depth[s.call]) * 10 }}>
                  <button className="row" onClick={() => { setPlaying(false); onStep(i); }}>
                    <span>{name(c.node, c.name)}</span>
                    <span className="muted small">{fmtTime(c.dt ?? 0)}</span>
                  </button>
                </li>
              );
            })}
          </ol>
          {steps.length > MAX_ROWS && <p className="muted small">The first {MAX_ROWS} of {steps.length} are listed; play or step to see the rest.</p>}
          {trace.unnamed > 0 && <p className="muted small">{trace.unnamed} calls ran in files the analysis doesn't have, so they aren't on the map.</p>}
        </>
      )}
    </section>
  );
}
