import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CityMap } from "./city";
import { CATEGORY_NAME, flaggedPlaces } from "./findings";
import { liveToken, NeedKey, runEvents, runFiles, runInfo, runInput, runStart, runStop, type LiveCall, type RunInfo, type RunWhere } from "./live";
import SandboxWorker from "./sandbox.worker.ts?worker&inline";
import type { FromWorker, StartRun } from "./sandbox.worker";
import type { StartNode } from "./node/node.worker";

/** A browser run is stopped after this long, like a container run. */
const BROWSER_TIMEOUT_MS = 600_000;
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

  const worker = useRef<Worker | null>(null);
  const endWorker = () => {
    worker.current?.terminate();
    worker.current = null;
  };
  useEffect(() => endWorker, []);
  const start = async (entry: string, args: string, where: RunWhere = "browser") => {
    setErr("");
    endWorker();
    try {
      const r = await runStart(entry, args, where);
      calls.current = [];
      counts.current = { out: 0, calls: 0, ends: 0 };
      setTrace(emptyTrace());
      const how = r.browser ? "   (in your browser's sandbox: no network, no access to your files)" : r.sandbox ? "   (in a container: no network, read-only)" : "   (run directly: trusted code only)";
      setLines([`$ ${r.command.join(" ")}${how}`]);
      setOutcome(null);
      setRunning(true);
      if (r.browser) await startInBrowser();
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };
  /** Hand the program to a worker running Python or JavaScript in the browser; it reports to
   *  the helper, so the run is followed exactly like a container run. The JavaScript worker is
   *  its own file from the helper, which gives it a stricter policy of its own. */
  const startInBrowser = async () => {
    const got = await runFiles();
    const w = got.kind === "node" ? new Worker(got.worker) : new SandboxWorker();
    worker.current = w;
    const limit = window.setTimeout(() => {
      if (worker.current !== w) return;
      endWorker();
      runStop().catch(() => undefined);
      setLines((l) => [...l, "(stopped after 10 minutes)"]);
    }, BROWSER_TIMEOUT_MS);
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === "status") setLines((l) => [...l, `# ${m.text}`]);
      if (m.type === "error") setErr(`could not run it in the browser: ${m.text}`);
      if (m.type === "done" || m.type === "error") {
        window.clearTimeout(limit);
        if (worker.current === w) endWorker();
      }
    };
    if (got.skipped) setLines((l) => [...l, `# ${got.skipped} file${got.skipped === 1 ? " was" : "s were"} left out (binary or too large)`]);
    if (got.kind === "node") {
      const msg: StartNode = { type: "start-node", base: location.origin, token: liveToken() ?? "", registry: got.registry, files: got.files, esm: got.esm, runtime: got.runtime, target: got.target };
      w.postMessage(msg);
      return;
    }
    const msg: StartRun = { type: "start", base: location.origin, token: liveToken() ?? "", pyodide: new URL(info?.pyodide ?? "", location.href).href, files: got.files, deps: got.deps, recorder: got.recorder, target: got.target };
    w.postMessage(msg);
  };
  const send = (text: string) => {
    setLines((l) => [...l, `> ${text}`]);
    runInput(text).catch((e) => setErr(String(e.message ?? e)));
  };
  const stop = () => {
    endWorker();
    runStop().catch(() => undefined);
  };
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
export function MonitorScreen({ run }: { run: LiveRunState }) {
  const [entry, setEntry] = useState("");
  const [args, setArgs] = useState("");
  const [where, setWhere] = useState<RunWhere>("browser");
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
  const canContainer = !!info && (info.sandbox || info.trusted);
  const blocked = info && where === "container" && !canContainer;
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
          <select value={where} onChange={(e) => setWhere(e.target.value as RunWhere)} aria-label="Where to run it" disabled={run.running} title="In the browser needs no setup: Python or JavaScript runs inside this page, cut off from the network and your files, with packages installed from PyPI or npm first. Full power runs real Python or Node.js in a Podman or Docker container, for code with native parts or that starts other programs.">
            <option value="browser">in the browser</option>
            <option value="container" disabled={!canContainer}>
              full power{canContainer ? "" : " (needs Podman/Docker)"}
            </option>
          </select>
          {run.running ? (
            <button onClick={run.stop}>Stop</button>
          ) : (
            <button onClick={() => run.start(entry, args, where)} disabled={!entry || !!blocked || !info?.has_files}>
              Run
            </button>
          )}
          <span className={`mon-status${run.running ? " on" : ""}`}>{run.status}</span>
        </div>
        <pre className="mon-out" ref={out}>
          {info && !info.entries.length && "This repository has no entry point to run from (a script, a __main__ or a command)."}
          {blocked && "Full power needs a sandbox: install Podman or Docker, then look up again. (Or start the helper with --trust-runs, only for code you trust.) Running in the browser needs nothing."}
          {info && !info.has_files && "The repository's files are not on this computer: open it from the start screen, or start the helper with --repo FOLDER."}
          {run.lines.map((l, i) => (
            <div key={i} className={l.startsWith("! ") ? "alarm" : l.startsWith("> ") ? "typed" : l.startsWith("$ ") ? "cmd" : l.startsWith("# ") ? "note" : ""}>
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
      <p className="look look-down" title="Press below the screen and drag down to glide back to the board, where the run is traced">
        <span aria-hidden>⌄</span> Scroll down to the board
      </p>
    </>
  );
}
