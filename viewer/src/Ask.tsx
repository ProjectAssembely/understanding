// Ask the AI a question of your own: from a tour stop, or from the search bar. The answer
// names the places that hold it; pressing one goes there. Only with the live helper.
import { useContext, useState } from "react";
import { KeyBox } from "./Breakdown";
import { LevelContext, type Level } from "./level";
import { ask, isLive, NeedKey, OverBudget, type Turn } from "./live";
import type { Index } from "./model";
import { Rich } from "./Rich";

export interface Answer {
  answer: string;
  places: string[];
}

/** Ask once; resolves with the answer, or rejects with NeedKey / OverBudget / an error. */
export function askQuestion(
  question: string,
  level: Level,
  at?: string,
  hints?: string[],
  context?: { story?: string; history?: Turn[] },
): Promise<Answer> {
  return ask({ what: "question", question, id: at, hints, level, ...context }).then(({ result }) => ({
    answer: String(result.answer ?? ""),
    places: Array.isArray(result.places) ? (result.places as string[]) : [],
  }));
}

export function AnswerView({ index, a, onGo }: { index: Index; a: Answer; onGo: (id: string) => void }) {
  return (
    <div className="answer">
      <p>
        <Rich text={a.answer} />
      </p>
      {a.places.length > 0 && (
        <div className="chips">
          {a.places.map((id) => (
            <button key={id} className="sunk" onClick={() => onGo(id)} title={id}>
              {index.byId.get(id)?.name ?? id}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function AskBox({
  index,
  at,
  hints,
  placeholder = "Ask a question about this…",
  onGo,
  onAnswer,
}: {
  index: Index;
  at?: string;
  hints?: string[];
  placeholder?: string;
  onGo: (id: string) => void;
  onAnswer?: (a: Answer) => void;
}) {
  const level = useContext(LevelContext);
  const [q, setQ] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "key" | string>("idle");
  const [a, setA] = useState<Answer | null>(null);
  if (!isLive) return <p className="ask-off muted small">To ask questions, open the map with <code>understanding serve</code>.</p>;
  const go = () => {
    const text = q.trim();
    if (!text) return;
    setState("busy");
    askQuestion(text, level, at, hints)
      .then((ans) => {
        setA(ans);
        setState("idle");
        onAnswer?.(ans);
      })
      .catch((e) => setState(e instanceof NeedKey ? "key" : e instanceof OverBudget ? e.message : String(e.message ?? e)));
  };
  return (
    <div className="ask">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <input value={q} maxLength={300} placeholder={placeholder} onChange={(e) => setQ(e.target.value)} aria-label="Your question" />
        <button className="sunk" disabled={state === "busy" || !q.trim()}>{state === "busy" ? "Asking…" : "Ask"}</button>
      </form>
      {state === "key" && <KeyBox onDone={go} />}
      {state !== "idle" && state !== "busy" && state !== "key" && <p className="muted small">{state}</p>}
      {a && <AnswerView index={index} a={a} onGo={onGo} />}
    </div>
  );
}
