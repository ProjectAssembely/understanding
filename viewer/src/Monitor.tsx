import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CityMap } from "./city";
import { CATEGORY_NAME, flaggedPlaces } from "./findings";
import { NeedKey, runEvents, runInfo, runInput, runStart, runStop, type LiveCall, type RunInfo } from "./live";
import type { Index } from "./model";
import { addCalls, emptyTrace, type LiveTrace } from "./monitor";

/** One run of the repo in the sandbox, followed live: its output, its calls on the board, and
 *  the chains that reached flagged code. */
export function useLiveRun(index: Index, map: CityMap) {
  const [info, setInfo] = useState<RunInfo | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [trace, setTrace] = useState<LiveTrace | null>(null);
  const [err, setErr] = useState("");
  const calls = useRef<LiveCall[]>([]);
  const counts = useRef({ out: 0, calls: 0, ends: 0 });
  const flagged = useMemo(() => flaggedPlaces(index, map), [index, map]);
  const flaggedRef = useRef(flagged);
  flaggedRef.current = flagged;
  const mapRef = useRef(map);
  mapRef.current = map;

  const refresh = useCallback(() => {
    runInfo()
      .then(setInfo)
      .catch((e) => setErr(e instanceof NeedKey ? "" : String(e.message ?? e)));
  }, []);

  useEffect(() => {
    if (!running) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      try {
        const c = counts.current;
        const ev = await runEvents(c.out, c.calls, c.ends);
        if (stop) return;
        c.out += ev.output.length;
        c.calls += ev.calls.length;
        c.ends += ev.ends.length;
        if (ev.output.length) setLines((l) => [...l, ...ev.output].slice(-2000));
        if (ev.calls.length) {
          for (const call of ev.calls) calls.current[call.c] = call;
          setTrace((t) => {
            const next = addCalls(t ?? emptyTrace(), calls.current, ev.calls, mapRef.current, flaggedRef.current);
            const fresh = next.alarms.slice(t?.alarms.length ?? 0);
            if (fresh.length) {
              const note = fresh.map((a) => `! ran ${CATEGORY_NAME[a.kind]} code in ${index.byId.get(a.place)?.name ?? a.place}: lit red on the board`);
              setLines((l) => [...l, ...note]);
            }
            return next;
          });
        }
        if (!ev.running) {
          setRunning(false);
          setOutcome(ev.outcome ?? "finished");
          return;
        }
      } catch (e) {
        setErr(String((e as Error).message ?? e));
        setRunning(false);
        return;
      }
      timer = window.setTimeout(tick, 250);
    };
    tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [running, index]);

  const start = async (entry: string, args: string) => {
    setErr("");
    try {
      const r = await runStart(entry, args);
      calls.current = [];
      counts.current = { out: 0, calls: 0, ends: 0 };
      setTrace(emptyTrace());
      setLines([`$ ${r.command.join(" ")}${r.sandbox ? "   (in a sandbox: no network, read-only)" : "   (run directly: trusted code only)"}`]);
      setOutcome(null);
      setRunning(true);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };
  const send = (text: string) => {
    setLines((l) => [...l, `> ${text}`]);
    runInput(text).catch((e) => setErr(String(e.message ?? e)));
  };
  const stop = () => runStop().catch(() => undefined);
  const clear = () => {
    setTrace(null);
    setLines([]);
    setOutcome(null);
  };
  const status = running ? "Running" : outcome ? `Stopped: ${outcome}` : "Ready";
  return { info, refresh, lines, running, outcome, trace, err, start, send, stop, clear, status };
}

export type LiveRunState = ReturnType<typeof useLiveRun>;

/** The monitor's screen, laid over the 3D screen once the camera faces it. */
export function MonitorScreen({ run, onDown }: { run: LiveRunState; onDown: () => void }) {
  const [entry, setEntry] = useState("");
  const [args, setArgs] = useState("");
  const [text, setText] = useState("");
  const out = useRef<HTMLPreElement>(null);
  const { refresh } = run;
  useEffect(() => refresh(), [refresh]);
  useEffect(() => {
    if (!entry && run.info?.entries.length) setEntry(run.info.entries[0].choice);
  }, [run.info, entry]);
  useEffect(() => {
    out.current?.scrollTo({ top: out.current.scrollHeight });
  }, [run.lines]);
  const info = run.info;
  const blocked = info && !info.sandbox && !info.trusted;
  return (
    <>
      <div className="monitor-screen" role="region" aria-label="Sky monitor">
        <div className="mon-bar">
          <select value={entry} onChange={(e) => setEntry(e.target.value)} aria-label="Where to start" disabled={run.running}>
            {(info?.entries ?? []).map((e) => (
              <option key={e.choice} value={e.choice}>
                {e.node} ({e.kind})
              </option>
            ))}
          </select>
          <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="arguments (optional)" aria-label="Arguments" disabled={run.running} spellCheck={false} />
          {run.running ? (
            <button onClick={run.stop}>Stop</button>
          ) : (
            <button onClick={() => run.start(entry, args)} disabled={!entry || !!blocked || !info?.has_files}>
              Run
            </button>
          )}
          <span className={`mon-status${run.running ? " on" : ""}`}>{run.status}</span>
        </div>
        <pre className="mon-out" ref={out}>
          {info && !info.entries.length && "This repository has no entry point to run from (a script, a __main__ or a command)."}
          {blocked && "Running needs a sandbox: install Podman or Docker, then look up again. (Or start the helper with --trust-runs, only for code you trust.)"}
          {info && !info.has_files && "The repository's files are not on this computer: open it from the start screen, or start the helper with --repo FOLDER."}
          {run.lines.map((l, i) => (
            <div key={i} className={l.startsWith("! ") ? "alarm" : l.startsWith("> ") ? "typed" : l.startsWith("$ ") ? "cmd" : ""}>
              {l}
            </div>
          ))}
        </pre>
        <form
          className="mon-in"
          onSubmit={(e) => {
            e.preventDefault();
            if (!run.running) return;
            run.send(text);
            setText("");
          }}
        >
          <span aria-hidden>›</span>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={run.running ? "type to the program, Enter to send" : "start a run to type to it"} disabled={!run.running} aria-label="Input to the program" spellCheck={false} />
        </form>
        {run.err && <p className="mon-err">{run.err}</p>}
      </div>
      <button className="look look-down" onClick={onDown} title="Look down at the board, where the run is traced">
        <span aria-hidden>⌄</span> Look down
      </button>
    </>
  );
}
