import { useEffect, useState } from "react";
import { chooseModel, isLive, openRepo, options, type Choice, type Options } from "./live";

/** The start screen: pick how code gets explained (the recommended choice is already picked),
 *  and name a repository to map. A saved map file can't reach the helper, so there it only
 *  offers to open an analysis.json. */
export function Start({ onClose, onFile }: { onClose?: () => void; onFile?: (f: File) => void }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const [pick, setPick] = useState<Choice["id"]>("claude");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [repo, setRepo] = useState("");
  const [state, setState] = useState<"" | "model" | "repo">("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!isLive) return;
    options()
      .then((o) => {
        setOpts(o);
        setPick(o.current.provider);
      })
      .catch((e) => setErr(String(e.message ?? e)));
  }, []);

  const chosen = opts?.choices.find((c) => c.id === pick);
  const local = pick === "ollama" || pick === "hybrid";

  const apply = async () => {
    setErr("");
    setState("model");
    try {
      const s = await chooseModel(pick, model.trim(), key.trim());
      setKey("");
      setNote(s.connected ? `Using ${s.model}.` : "Chosen. Add an API key below, or sign in with `ant auth login`, to start explaining.");
      setOpts(await options());
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setState("");
    }
  };

  const open = async () => {
    if (!repo.trim()) return;
    setErr("");
    setState("repo");
    try {
      await openRepo(repo.trim());
      window.location.reload();
    } catch (e) {
      setErr(String((e as Error).message ?? e));
      setState("");
    }
  };

  return (
    <div className="start" role="dialog" aria-label="Start">
      <div className="start-card">
        <div className="start-head">
          <h1>Understanding</h1>
          {onClose && (
            <button className="link" onClick={onClose} aria-label="Close">
              Back to the map
            </button>
          )}
        </div>

        <section>
          <h2>Map a repository</h2>
          {isLive ? (
            <form
              className="start-repo"
              onSubmit={(e) => {
                e.preventDefault();
                open();
              }}
            >
              <input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="owner/name, a GitHub link, or a folder on this computer"
                aria-label="Repository"
                spellCheck={false}
              />
              <button className="start-go" disabled={!repo.trim() || state === "repo"}>
                {state === "repo" ? "Reading…" : "Map it"}
              </button>
            </form>
          ) : (
            <p className="muted small">
              To map a repository from here, start the helper with <code>understanding serve</code>.
            </p>
          )}
          <p className="muted small">
            The code is read, never run. {onFile && "Or open a saved analysis.json: "}
            {onFile && <input type="file" accept=".json,application/json" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />}
          </p>
        </section>

        <section>
          <h2>Explanations by</h2>
          {!isLive && <p className="muted small">Choosing a model needs the helper: <code>understanding serve</code>.</p>}
          {isLive && !opts && !err && <p className="muted small">Looking for what's installed…</p>}
          {opts && (
            <>
              <ul className="choices">
                {opts.choices.map((c) => (
                  <li key={c.id}>
                    <label className={`choice${pick === c.id ? " on" : ""}${c.available ? "" : " off"}`}>
                      <input type="radio" name="provider" checked={pick === c.id} disabled={!c.available} onChange={() => setPick(c.id)} />
                      <span className="c-body">
                        <span className="c-name">
                          {c.name}
                          {c.recommended && <span className="badge">Recommended</span>}
                          {opts.current.provider === c.id && opts.current.connected && <span className="badge quiet">In use</span>}
                        </span>
                        <span className="c-detail">{c.detail}</span>
                        {!c.available && (
                          <span className="c-detail">
                            {c.id === "claude-code" ? "Install Claude Code to use this." : "Install Ollama (ollama.com) and start it to use this."}
                          </span>
                        )}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              <div className="start-own">
                <label>
                  <span>{local ? "Local model" : "Your own model (optional)"}</span>
                  <input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    list={local ? "local-models" : undefined}
                    placeholder={local ? chosen?.models?.[0] ?? "qwen2.5-coder:7b" : "leave empty for the recommended pair"}
                    spellCheck={false}
                  />
                  {local && (
                    <datalist id="local-models">
                      {(chosen?.models ?? []).map((m) => <option key={m} value={m} />)}
                    </datalist>
                  )}
                </label>
                {chosen?.needs_key && (
                  <label>
                    <span>Anthropic API key</span>
                    <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-… (kept in memory only, never saved)" autoComplete="off" />
                  </label>
                )}
                <button className="start-go" onClick={apply} disabled={state === "model" || !chosen?.available}>
                  {state === "model" ? "Connecting…" : "Use this"}
                </button>
              </div>
              {note && <p className="muted small">{note}</p>}
            </>
          )}
        </section>
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  );
}
