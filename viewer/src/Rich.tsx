import { createContext, useContext, type ReactNode } from "react";

/** Class names from the analysis, so a bare `Session` in a sentence is boxed like code. */
export const NamesContext = createContext<Set<string>>(new Set());

// Things in an explanation that are code, not English:
//   `anything in backticks`, dotted.names, calls(), snake_case, _private, CamelCaseWords
const CODEISH =
  /`([^`\n]+)`|\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+(?:\(\))?|[A-Za-z_]\w*\(\)|[A-Za-z]\w*_\w+|_\w+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)\b|\b([A-Z]\w+)\b/g;

/** One explanation sentence, with every function, class or variable name in a small light box. */
export function Rich({ text }: { text: string | undefined | null }) {
  const names = useContext(NamesContext);
  if (!text) return null;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(CODEISH)) {
    const word = m[1] ?? m[2] ?? m[3];
    if (m[3] && !names.has(m[3])) continue; // a capitalised English word, not a class
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <code key={m.index} className="nm">
        {word}
      </code>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}
