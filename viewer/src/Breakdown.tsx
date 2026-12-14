import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Rich } from "./Rich";
import { ExplanationCard } from "./Details";
import { readFlow } from "./flow";
import { FlowGraph } from "./FlowGraph";
import { glossary } from "./glossary";
import { kidWords } from "./kid";
import { explanationFor, keepExplanation, useLevel } from "./level";
import { useWindowBox } from "./winbox";
import { highlight, type Tok } from "./highlight";
import { ask, isLive, NeedKey, onUsage, OverBudget, sendKey, status, type Status, type Usage } from "./live";
import type { Index } from "./model";
import type { Explanation, GNode } from "./types";

/** Asks for an Anthropic key and hands it to the local helper. It is never kept in the page. */
export function KeyBox({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    sendKey(key)
      .then(() => {
        setKey("");
        onDone();
      })
      .catch((e) => setErr(String(e.message ?? e)))
      .finally(() => setBusy(false));
  };
  return (
    <form className="keybox" onSubmit={submit}>
      <div className="kb-title">Connect Claude</div>
      <p>
        Paste your Anthropic API key. It goes only to the helper running on this computer and stays in
        its memory until you stop it. It is never saved in the page or the map file.
      </p>
      <div className="kb-row">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-ant-…"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <button className="primary" disabled={busy || !key.trim()}>{busy ? "Connecting…" : "Connect"}</button>
      </div>
      {err && <p className="error small">{err}</p>}
      <p className="muted small">
        No key? Create one at{" "}
        <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">console.anthropic.com</a>, or
        stop the helper and run <code>ant auth login</code> first. To use your Claude Pro or Max plan instead, start it with{" "}
        <code>--provider claude-code</code>; to run free on this computer, with <code>--provider ollama</code>.
      </p>
    </form>
  );
}

/** How much of today's cap is used, and this session's, in one small line. */
function UsageMeter({ u }: { u: Usage }) {
  const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString());
  const cap = (n: number) => (n ? k(n) : "no cap");
  const pct = u.caps.daily_tokens ? u.today.tokens / u.caps.daily_tokens : 0;
  return (
    <span
      className={`usage${pct > 0.8 ? " high" : ""}`}
      title={
        `This session: ${u.session.requests} of ${cap(u.caps.session_requests)} requests, ` +
        `${k(u.session.tokens)} of ${cap(u.caps.session_tokens)} tokens.\n` +
        `Today: ${u.today.requests} of ${cap(u.caps.daily_requests)} requests, ` +
        `${k(u.today.tokens)} of ${cap(u.caps.daily_tokens)} tokens.\n` +
        "Answers already written are free. Change the caps with --max-tokens, --daily-tokens and friends."
      }
    >
      today {k(u.today.tokens)} / {cap(u.caps.daily_tokens)} tokens
    </span>
  );
}

type Word = { line: number; token: string; kind: Tok["k"] };
type Lines = { overview: string; lines: { line: number; text: string }[] };
type RangeEx = { summary: string; steps: string[]; watch_for: string; start: number; end: number };

const firstSentence = (s?: string | null) => (s ? (s.split(/(?<=\.)\s/)[0] ?? s).trim() : "");

/**
 * The breakdown of one function or class. The code stays as it is on the left. On the right:
 * one line on what it does, then a picture of how it flows, then short notes for whatever is
 * picked (a step, a line, a word, or lines picked together with Shift and a drag). Words are
 * answered from the glossary and the analyzer, never by the model.
 */
export function Breakdown({ index, node, onClose }: { index: Index; node: GNode; onClose: () => void }) {
  const [st, setSt] = useState<Status | null>(null);
  const [needKey, setNeedKey] = useState(false);
  const [err, setErr] = useState("");
  const level = useLevel();
  const [fn, setFn] = useState<Explanation | null>(explanationFor(index.analysis, node.id, level) ?? null);
  const [lines, setLines] = useState<Lines | null>(null);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [selLine, setSelLine] = useState<number | null>(null);
  const [word, setWord] = useState<Word | null>(null);
  // where the clicked word sits on screen: its meaning floats just above it
  const [tipAt, setTipAt] = useState<{ x: number; y: number; below: boolean } | null>(null);
  // hovering a word for a moment gives its meaning in the plainest words ("like I'm four")
  const [peek, setPeek] = useState<{ w: Word; x: number; y: number; below: boolean } | null>(null);
  const peekTimer = useRef<number | undefined>(undefined);
  const unpeek = () => {
    window.clearTimeout(peekTimer.current);
    setPeek(null);
  };
  const tipTimer = useRef<number | undefined>(undefined);
  const keepTip = () => window.clearTimeout(tipTimer.current);
  const dropTip = () => {
    keepTip();
    tipTimer.current = window.setTimeout(() => (setWord(null), setTipAt(null)), 220);
  };
  const [step, setStep] = useState<number | null>(null);
  const [hot, setHot] = useState<number | null>(null);
  // lines picked together with Shift and a drag
  const [range, setRange] = useState<[number, number] | null>(null);
  const [rangeEx, setRangeEx] = useState<RangeEx | null>(null);
  const dragging = useRef<[number, number] | null>(null);
  const codeBox = useRef<HTMLDivElement>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [capped, setCapped] = useState("");
  useEffect(() => {
    const off = onUsage(setUsage);
    return () => {
      off();
    };
  }, []);

  const text = node.path ? index.analysis.sources?.[node.path] : undefined;
  const start = node.line_start ?? 1;
  const src = useMemo(() => (text ? text.split("\n").slice(start - 1, node.line_end ?? start) : []), [text, start, node.line_end]);
  const toks = useMemo(() => highlight(src, node.language), [src, node.language]);
  const flow = useMemo(() => (src.length ? readFlow(src, start) : null), [src, start]);
  const noteAt = useMemo(() => new Map((lines?.lines ?? []).map((l) => [l.line, l.text])), [lines]);
  // what the analyzer knows about the names this code calls
  const known = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of index.out.get(node.id) ?? []) {
      if (e.kind !== "calls") continue;
      const t = index.byId.get(e.target);
      if (!t) continue;
      const what = `${t.kind} ${t.id.replace(/^ext:/, "")}${t.doc ? `: ${firstSentence(t.doc)}` : ""}`;
      for (const c of flow?.callees ?? []) if (c.split(".").pop() === t.name && !m.has(c)) m.set(c, what);
    }
    return m;
  }, [index, node.id, flow]);

  const busy = (k: string, on: boolean) =>
    setLoading((s) => {
      const n = new Set(s);
      if (on) n.add(k);
      else n.delete(k);
      return n;
    });
  const fail = (e: unknown) => {
    if (e instanceof NeedKey) setNeedKey(true);
    else if (e instanceof OverBudget) setCapped(e.message);
    else setErr(String((e as Error).message ?? e));
  };

  const loadAll = () => {
    setNeedKey(false);
    setErr("");
    const have = explanationFor(index.analysis, node.id, level);
    setFn(have ?? null);
    setLines(null);
    if (!have) {
      busy("fn", true);
      ask({ what: "node", id: node.id, level })
        .then(({ result }) => {
          const e = result as unknown as Explanation;
          keepExplanation(index.analysis, node.id, level, e);
          setFn(e);
        })
        .catch(fail)
        .finally(() => busy("fn", false));
    }
    busy("lines", true);
    ask({ what: "lines", id: node.id, level })
      .then(({ result }) => setLines(result as unknown as Lines))
      .catch(fail)
      .finally(() => busy("lines", false));
  };

  useEffect(() => {
    if (!isLive) return;
    status()
      .then((s) => {
        setSt(s);
        if (s.connected) loadAll();
        else setNeedKey(true);
      })
      .catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, level]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const clearPick = () => {
    setRange(null);
    setWord(null);
    setSelLine(null);
    setStep(null);
  };
  const askRange = (a: number, b: number) => {
    const [s, e] = [Math.min(a, b), Math.max(a, b)];
    clearPick();
    setRange([s, e]);
    setRangeEx(null);
    if (!isLive || needKey) return;
    busy("range", true);
    ask({ what: "range", id: node.id, line: s, end: e, level })
      .then(({ result }) => setRangeEx(result as unknown as RangeEx))
      .catch(fail)
      .finally(() => busy("range", false));
  };
  useEffect(() => {
    // the drag ends wherever the mouse is let go
    const up = () => {
      const r = dragging.current;
      if (!r) return;
      dragging.current = null;
      askRange(r[0], r[1]);
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  });
  const downOn = (n: number, e: React.MouseEvent) => {
    if (!e.shiftKey) return;
    e.preventDefault(); // no text selection while picking lines
    window.getSelection()?.removeAllRanges();
    const r: [number, number] = [selLine ?? n, n];
    dragging.current = r;
    setRange(r);
  };
  const overLine = (n: number) => {
    if (!dragging.current) return;
    dragging.current = [dragging.current[0], n];
    setRange(dragging.current);
  };

  const pickStep = (i: number) => {
    clearPick();
    setStep(i);
    const s = flow?.steps[i];
    codeBox.current?.querySelector(`[data-line="${s?.from}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  const lo = range ? Math.min(...range) : 0;
  const hi = range ? Math.max(...range) : 0;
  const picked = step !== null && flow ? flow.steps[step] : null;
  const lit = hot !== null && flow ? flow.steps[hot] : picked;
  const clickable = (k: Tok["k"]) => k === "name" || k === "kw" || k === "bi" || k === "self" || k === "def";

  /** A word's meaning without the model: the glossary, else what the analyzer and the code say. */
  const define = (w: Word): { tag: string; text: string } => {
    const g = glossary(w.token);
    if (g) return { tag: `Python ${g.kind}`, text: g.text };
    if (w.token === node.name) return { tag: "this " + node.kind, text: fn?.summary ?? firstSentence(node.doc) ?? "" };
    const line = (index.analysis.sources?.[node.path ?? ""] ?? "").split("\n")[w.line - 1] ?? "";
    for (const e of index.out.get(node.id) ?? []) {
      const t = index.byId.get(e.target);
      if (e.kind === "calls" && e.evidence.line === w.line && t?.name === w.token) {
        return { tag: t.kind === "external" ? "from a library" : `a ${t.kind} in this repo`, text: `${t.id.replace(/^ext:/, "")}${t.doc ? `: ${firstSentence(t.doc)}` : ""}` };
      }
    }
    if (flow?.inputs.some((p) => p.replace(/^\*+/, "") === w.token)) return { tag: "an input", text: `One of the values handed to ${node.name} when it is called.` };
    const set = src.findIndex((l) => new RegExp(`(^|[\\s,(])${w.token}\\s*(=[^=]|:[^=]|\\+=|-=)`).test(l) || new RegExp(`\\bfor\\s+.*\\b${w.token}\\b.*\\bin\\b`).test(l));
    if (set >= 0) return { tag: "a local name", text: `A value this ${node.kind} keeps for itself, first set on line ${start + set}.` };
    if (new RegExp(`\\.${w.token}\\b`).test(line)) return { tag: "an attribute", text: `A field or method of the value just before the dot.` };
    const def = index.analysis.nodes.find((n) => n.name === w.token && n.kind !== "external");
    if (def) return { tag: `a ${def.kind} in this repo`, text: `${def.id}${def.doc ? `: ${firstSentence(def.doc)}` : ""}` };
    return { tag: "a name", text: "A name from outside this code: an import, a library or a global." };
  };
  const wd = word ? define(word) : null;
  const lead = fn?.summary ?? firstSentence(node.doc);
  const win = useWindowBox("understanding.breakdown.box");
  const [hintOn, setHintOn] = useState(true);
  useEffect(() => {
    setHintOn(true);
    const t = window.setTimeout(() => setHintOn(false), 3000);
    return () => window.clearTimeout(t);
  }, [node.id]);

  return (
    <div className="bd-back" onClick={onClose}>
      <div
        className="bd"
        role="dialog"
        aria-label={`Breakdown of ${node.name}`}
        onClick={(e) => e.stopPropagation()}
        style={{ width: win.box.w, height: win.box.h, transform: `translate(${win.box.x}px, ${win.box.y}px)` }}
      >
        <div className="bd-head" onPointerDown={win.onMoveStart} onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && win.reset()} title="Drag to move. Double-click to put it back.">
          <div>
            <div className="bd-kicker">Breakdown</div>
            <h2>{node.name}</h2>
            <span className="mono muted">
              {node.path}:{node.line_start}-{node.line_end}
            </span>
          </div>
          {/* how to use it, in the empty space of the title bar; gone after three seconds */}
          <p className={`bd-hint bd-hint-head${hintOn ? "" : " gone"}`} aria-hidden={!hintOn}>
            Click a step in the picture, a line, or any dotted word for its meaning; rest on a word for the simplest one. Hold <kbd>Shift</kbd> and drag over lines to explain them together.
          </p>
          <div className="bd-tools">
            {st?.model && <span className="tcount">{st.model}</span>}
            {(usage ?? st?.usage) && <UsageMeter u={(usage ?? st?.usage)!} />}
            <button className="icon round" onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>
        {capped && (
          <div className="bd-capped" role="status">
            <b>Usage cap reached.</b> {capped}
          </div>
        )}
        <div className="bd-body">
          <div className="bd-code" ref={codeBox} onScroll={() => {
            unpeek();
            if (word) (setWord(null), setTipAt(null));
          }}>
            {!text && <p className="muted">No source in this analysis.</p>}
            {toks.map((line, i) => {
              const n = start + i;
              const cls =
                (selLine === n ? " on" : "") +
                (range && n >= lo && n <= hi ? " inrange" : "") +
                (lit && n >= lit.from && n <= lit.to ? " lit" : "");
              return (
                <div key={n} data-line={n} className={`bd-line${cls}`} onMouseDown={(e) => downOn(n, e)} onMouseEnter={() => overLine(n)}>
                  <div
                    className="bd-src"
                    onClick={(e) => {
                      if (e.shiftKey) return;
                      clearPick();
                      setSelLine(n);
                    }}
                  >
                    <span className="ln">{n}</span>
                    <span className="bd-text">
                      {line.map((t, j) =>
                        clickable(t.k) ? (
                          <span
                            key={j}
                            className={`tk-${t.k} word${word?.line === n && word.token === t.t ? " picked" : ""}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (e.shiftKey) return;
                              clearPick();
                              keepTip();
                              unpeek();
                              setSelLine(n);
                              setWord({ line: n, token: t.t, kind: t.k });
                              const r = e.currentTarget.getBoundingClientRect();
                              const below = r.top < 140; // no room above: show it underneath
                              setTipAt({ x: r.left + r.width / 2, y: below ? r.bottom : r.top, below });
                            }}
                            onMouseEnter={(e) => {
                              keepTip();
                              const r = e.currentTarget.getBoundingClientRect();
                              const w: Word = { line: n, token: t.t, kind: t.k };
                              window.clearTimeout(peekTimer.current);
                              peekTimer.current = window.setTimeout(() => {
                                const below = r.top < 100;
                                setPeek({ w, x: r.left + r.width / 2, y: below ? r.bottom : r.top, below });
                              }, 450);
                            }}
                            onMouseLeave={() => {
                              unpeek();
                              if (word) dropTip();
                            }}
                          >
                            {t.t}
                          </span>
                        ) : (
                          <span key={j} className={t.k ? `tk-${t.k}` : undefined}>{t.t}</span>
                        ),
                      )}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="bd-side">
            {lead ? (
              <p className="bd-lead"><Rich text={lead} /></p>
            ) : (
              loading.has("fn") && <p className="bd-lead muted">Reading what it does…</p>
            )}

            {needKey && <KeyBox onDone={loadAll} />}
            {err && <p className="error small">{err}</p>}

            {picked && (
              <div className="bd-card focus-card">
                <div className="ex-head">
                  <span>{picked.from === picked.to ? `Line ${picked.from}` : `Lines ${picked.from} to ${picked.to}`}</span>
                  <button className="link small" onClick={() => askRange(picked.from, picked.to)} title="Explain these lines together">
                    explain together
                  </button>
                </div>
                <Notes from={picked.from} to={picked.to} noteAt={noteAt} waiting={loading.has("lines")} />
              </div>
            )}

            {range && (
              <div className="bd-card focus-card">
                <div className="ex-head">
                  <span>{lo === hi ? `Line ${lo}` : `Lines ${lo} to ${hi}, together`}</span>
                  <button className="link small" onClick={() => setRange(null)}>clear</button>
                </div>
                {loading.has("range") && <p className="muted">Reading these lines together…</p>}
                {rangeEx && (
                  <>
                    <p className="bd-say"><Rich text={rangeEx.summary} /></p>
                    {rangeEx.steps?.length > 0 && (
                      <ol className="bd-steps">{rangeEx.steps.map((s, i) => <li key={i}><Rich text={s} /></li>)}</ol>
                    )}
                    {rangeEx.watch_for && <p className="bd-watch"><Rich text={rangeEx.watch_for} /></p>}
                  </>
                )}
                {!isLive && <p className="muted small">Open the map with <code>understanding serve</code> to explain lines.</p>}
              </div>
            )}

            {selLine !== null && !range && !picked && (
              <div className="bd-card focus-card">
                <div className="ex-head"><span>Line {selLine}</span></div>
                <Notes from={selLine} to={selLine} noteAt={noteAt} waiting={loading.has("lines")} />
              </div>
            )}


            {flow && (flow.steps.length > 0 || flow.inputs.length > 0) && (
              <div className="bd-card flow-card">
                <FlowGraph flow={flow} picked={step} onPick={pickStep} onHover={setHot} known={known} />
              </div>
            )}

            {!isLive && (
              <p className="muted small">
                Opened as a file: the picture and the word meanings work; for notes on lines, open it with{" "}
                <code>understanding serve analysis.json</code>.
              </p>
            )}

            {fn && <ExplanationCard e={fn} id={node.id} lead={false} />}
          </div>
        </div>
        <div className="bd-grip" onPointerDown={win.onSizeStart} aria-hidden title="Drag to resize" />
      </div>
      {word && wd && tipAt &&
        createPortal(
          <div
            className={`word-tip${tipAt.below ? " below" : ""}`}
            role="tooltip"
            style={{ left: Math.min(Math.max(tipAt.x, 170), window.innerWidth - 170), top: tipAt.y }}
            onMouseEnter={keepTip}
            onMouseLeave={dropTip}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="word-tip-head">
              <code>{word.token}</code>
              <span>{wd.tag}</span>
            </div>
            {level === "simple" ? (
              <>
                <div className="word-tip-text">{kidWords(word.token, wd.tag, node.kind)}</div>
                <div className="word-tip-kid">More: <Rich text={wd.text} /></div>
              </>
            ) : (
              <>
                <div className="word-tip-text"><Rich text={wd.text} /></div>
                <div className="word-tip-kid">Simply: {kidWords(word.token, wd.tag, node.kind)}</div>
              </>
            )}
          </div>,
          document.body,
        )}
      {peek && !word &&
        createPortal(
          <div
            className={`word-tip kid${peek.below ? " below" : ""}`}
            role="tooltip"
            style={{ left: Math.min(Math.max(peek.x, 120), window.innerWidth - 120), top: peek.y }}
          >
            {kidWords(peek.w.token, define(peek.w).tag, node.kind)}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** The short notes for a run of lines, one per line that has one. */
function Notes({ from, to, noteAt, waiting }: { from: number; to: number; noteAt: Map<number, string>; waiting: boolean }) {
  const rows: [number, string][] = [];
  for (let n = from; n <= to; n++) {
    const t = noteAt.get(n);
    if (t) rows.push([n, t]);
  }
  if (!rows.length) {
    return (
      <p className="muted small">
        {waiting ? "Reading the lines…" : isLive ? "Nothing to say about these lines on their own." : "Notes need the live helper."}
      </p>
    );
  }
  return (
    <ul className="bd-notes">
      {rows.map(([n, t]) => (
        <li key={n}>
          <span className="ln">{n}</span>
          <span><Rich text={t} /></span>
        </li>
      ))}
    </ul>
  );
}
