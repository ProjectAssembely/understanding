import { useEffect, useMemo, useState } from "react";
import { ExplanationCard } from "./Details";
import { glossary } from "./glossary";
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
type WordEx = { summary?: string; meaning: string; here: string; related: string[] };

/**
 * The in-depth breakdown of one function or class: what it does as a whole, then each line,
 * then any single word. Reserved words and built-ins are explained from a fixed glossary;
 * everything else is asked of the model through the local helper, grounded on the analyzer's
 * facts, and cached.
 */
export function Breakdown({ index, node, onClose }: { index: Index; node: GNode; onClose: () => void }) {
  const [st, setSt] = useState<Status | null>(null);
  const [needKey, setNeedKey] = useState(false);
  const [err, setErr] = useState("");
  const [fn, setFn] = useState<Explanation | null>(index.analysis.explanations?.[node.id] ?? null);
  const [lines, setLines] = useState<Lines | null>(null);
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [selLine, setSelLine] = useState<number | null>(null);
  const [word, setWord] = useState<Word | null>(null);
  const [wordEx, setWordEx] = useState<WordEx | null>(null);
  const [notes, setNotes] = useState(true);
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
  const toks = useMemo(() => highlight(src), [src]);
  const noteAt = useMemo(() => new Map((lines?.lines ?? []).map((l) => [l.line, l.text])), [lines]);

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
    if (!fn) {
      busy("fn", true);
      ask({ what: "node", id: node.id })
        .then(({ result }) => {
          const e = result as unknown as Explanation;
          (index.analysis.explanations ??= {})[node.id] = e;
          setFn(e);
        })
        .catch(fail)
        .finally(() => busy("fn", false));
    }
    busy("lines", true);
    ask({ what: "lines", id: node.id })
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
  }, [node.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pickWord = (w: Word) => {
    setWord(w);
    setSelLine(w.line);
    setWordEx(null);
    const g = glossary(w.token);
    if (g?.kind === "keyword") return; // reserved words need no model
    if (!isLive || needKey) return;
    busy("word", true);
    ask({ what: "token", id: node.id, line: w.line, token: w.token })
      .then(({ result }) => setWordEx(result as unknown as WordEx))
      .catch(fail)
      .finally(() => busy("word", false));
  };

  const clickable = (k: Tok["k"]) => k === "name" || k === "kw" || k === "bi" || k === "self" || k === "def";
  const g = word ? glossary(word.token) : null;

  return (
    <div className="bd-back" onClick={onClose}>
      <div className="bd" role="dialog" aria-label={`Breakdown of ${node.name}`} onClick={(e) => e.stopPropagation()}>
        <div className="bd-head">
          <div>
            <div className="bd-kicker">Breakdown</div>
            <h2>{node.name}</h2>
            <span className="mono muted">
              {node.path}:{node.line_start}-{node.line_end}
            </span>
          </div>
          <div className="bd-tools">
            {lines && (
              <label>
                <input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} /> notes under each line
              </label>
            )}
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
          <div className="bd-code">
            {!text && <p className="muted">No source in this analysis.</p>}
            {toks.map((line, i) => {
              const n = start + i;
              const note = noteAt.get(n);
              return (
                <div key={n} className={`bd-line${selLine === n ? " on" : ""}${note ? " has" : ""}`}>
                  <div className="bd-src" onClick={() => (setSelLine(n), setWord(null))}>
                    <span className="ln">{n}</span>
                    <span className="bd-text">
                      {line.map((t, j) =>
                        clickable(t.k) ? (
                          <span
                            key={j}
                            className={`tk-${t.k} word${word?.line === n && word.token === t.t ? " picked" : ""}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              pickWord({ line: n, token: t.t, kind: t.k });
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
                  {notes && note && <div className="bd-note">{note}</div>}
                </div>
              );
            })}
          </div>
          <div className="bd-side">
            {!isLive && (
              <div className="bd-card">
                <div className="kb-title">Live explanations are off</div>
                <p>
                  This map was opened as a file, so it cannot reach a model. To explain every line and word, open it
                  with <code>understanding serve analysis.json</code>. Reserved words still work: click one in the code.
                </p>
              </div>
            )}
            {needKey && <KeyBox onDone={loadAll} />}
            {err && <p className="error small">{err}</p>}

            {word && (
              <div className="bd-card word-card">
                <div className="ex-head">
                  <span>
                    The word <code>{word.token}</code> · line {word.line}
                  </span>
                  {g && <span className="tcount">Python {g.kind}</span>}
                </div>
                {g && <p>{g.text}</p>}
                {loading.has("word") && <p className="muted">Looking at this line…</p>}
                {wordEx && (
                  <>
                    {!g && <p>{wordEx.meaning}</p>}
                    <div className="ex-label">Here</div>
                    <p>{wordEx.here}</p>
                    {wordEx.related?.length > 0 && (
                      <p className="muted small">Goes with: {wordEx.related.join(", ")}</p>
                    )}
                  </>
                )}
                {!g && !wordEx && !loading.has("word") && !isLive && (
                  <p className="muted">A name from this code. Open with <code>understanding serve</code> to have it explained.</p>
                )}
              </div>
            )}
            {selLine !== null && !word && (
              <div className="bd-card">
                <div className="ex-head">
                  <span>Line {selLine}</span>
                </div>
                <pre className="bd-quote">{src[selLine - start]?.trim()}</pre>
                {noteAt.get(selLine) ? (
                  <p>{noteAt.get(selLine)}</p>
                ) : (
                  <p className="muted small">{loading.has("lines") ? "Reading the lines…" : "No note for this line (blank, a bracket or part of the line above)."}</p>
                )}
                <p className="muted small">Click any word on the line to go one level deeper.</p>
              </div>
            )}
            {lines && (
              <div className="bd-card">
                <div className="ex-head"><span>How the code is laid out</span></div>
                <p>{lines.overview}</p>
              </div>
            )}
            {loading.has("lines") && !lines && <p className="muted">Reading it line by line…</p>}
            {fn ? <ExplanationCard e={fn} /> : loading.has("fn") && <p className="muted">Explaining the whole {node.kind}…</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
