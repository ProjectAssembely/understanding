// How one function flows, read straight from its source: what goes in, the steps of its body
// in order, the functions each step calls, and what comes out. No model is involved, so it
// works in a saved map too. (Real values need a run of the code: that is the later tracing
// milestone.)

export type StepKind = "branch" | "loop" | "guard" | "with" | "set" | "do" | "return" | "raise";

export interface Step {
  kind: StepKind;
  label: string;
  /** First and last source line, inclusive. */
  from: number;
  to: number;
  /** Names it calls, in order, once each. */
  calls: string[];
  /** It can end the function from inside (a return or raise in its block). */
  exits: boolean;
}

export interface Flow {
  inputs: string[];
  steps: Step[];
  outputs: { line: number; text: string; raise: boolean }[];
  callees: string[];
}

const NOT_CALLS = new Set([
  "if", "elif", "while", "for", "return", "not", "and", "or", "in", "is", "with", "assert", "yield",
  "print", "len", "isinstance", "str", "int", "float", "bool", "dict", "list", "set", "tuple",
  "super", "getattr", "setattr", "hasattr", "type", "range", "enumerate", "zip", "sorted", "min", "max",
  "lambda", "await", "except", "raise", "del", "repr", "iter", "next", "any", "all", "sum", "map", "filter",
]);

const indentOf = (s: string) => s.length - s.trimStart().length;

/** Top-level names in a comma list, ignoring commas inside brackets. */
function splitTop(s: string) {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if ("([{".includes(ch)) depth++;
    if (")]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function strip(line: string) {
  // drop string contents and comments, so calls and keywords are only found in code
  return line
    .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""')
    .replace(/#.*$/, "");
}

function callsIn(text: string) {
  const out: string[] = [];
  for (const m of strip(text).matchAll(/([A-Za-z_][\w.]*)\s*\(/g)) {
    const name = m[1].replace(/^self\./, "");
    const last = name.split(".").pop()!;
    if (NOT_CALLS.has(name) || NOT_CALLS.has(last) || /^[A-Z]\w*Error$/.test(last)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

const clip = (s: string, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Read the flow of a function whose source lines are `src`, the first being line `start`. */
export function readFlow(src: string[], start: number): Flow {
  // 1. the signature: from `def` to the line that ends it
  let i = src.findIndex((l) => /^\s*(async\s+)?def\s/.test(l) || /^\s*class\s/.test(l));
  if (i < 0) i = 0;
  let sig = "";
  let depth = 0;
  let j = i;
  for (; j < src.length; j++) {
    const l = strip(src[j]);
    sig += ` ${l.trim()}`;
    for (const ch of l) {
      if ("([{".includes(ch)) depth++;
      if (")]}".includes(ch)) depth--;
    }
    if (depth <= 0 && /:\s*$/.test(l.trimEnd())) break;
  }
  const inner = sig.slice(sig.indexOf("(") + 1, sig.lastIndexOf(")"));
  const inputs = splitTop(inner)
    .map((p) => p.trim().replace(/[:=].*$/s, "").trim())
    .filter((p) => p && p !== "/" && p !== "*" && p !== "self" && p !== "cls");

  // 2. the body, skipping a docstring
  let k = j + 1;
  while (k < src.length && !src[k].trim()) k++;
  const q = src[k]?.trim().slice(0, 3);
  if (q === '"""' || q === "'''") {
    const closes = src[k].trim().length > 3 && src[k].trim().endsWith(q) && src[k].trim().length >= 6;
    if (!closes) {
      k++;
      while (k < src.length && !src[k].includes(q)) k++;
    }
    k++;
  }
  const bodyIndent = src.slice(k).find((l) => l.trim() && !l.trim().startsWith("#"));
  const base = bodyIndent ? indentOf(bodyIndent) : 4;

  // 3. top-level statements of the body, each with the lines nested under it
  const stmts: { from: number; to: number; head: string; text: string }[] = [];
  for (let n = k; n < src.length; n++) {
    const l = src[n];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) === base && !/^\s*[)\]}]/.test(l)) stmts.push({ from: n, to: n, head: l.trim(), text: l });
    else if (stmts.length) {
      const s = stmts[stmts.length - 1];
      s.to = n;
      s.text += `\n${l}`;
    }
  }

  const steps: Step[] = [];
  const outputs: Flow["outputs"] = [];
  for (const s of stmts) {
    const h = strip(s.head).trim();
    const first = h.split(/[\s(:]/)[0];
    let kind: StepKind = "do";
    const shown = s.head.replace(/\s+#.*$/, "").trim(); // labels keep their strings
    let label = clip(shown.replace(/:$/, ""));
    const only = /^(?:await\s+)?([A-Za-z_][\w.]*)\(.*\)$/.exec(h); // a bare call
    if (only) label = clip(`call ${only[1].replace(/^self\./, "")}`);
    if (first === "if" || first === "elif" || first === "else") kind = "branch";
    else if (first === "for" || first === "while") kind = "loop";
    else if (first === "try" || first === "except" || first === "finally") kind = "guard";
    else if (first === "with" || (first === "async" && h.startsWith("async with"))) kind = "with";
    else if (first === "return" || first === "yield") kind = "return";
    else if (first === "raise") kind = "raise";
    else if (/^[\w.,\s*[\]]+\s*(=|\+=|-=|\|=|:)[^=]/.test(h)) {
      kind = "set";
      label = `set ${clip(h.split(/\s*(?:=|\+=|-=|\|=|:)/)[0].replace(/^self\./, ""), 24)}`;
    }
    if (kind === "guard" && first !== "try") label = clip(shown.replace(/:$/, ""));
    const lines = s.text.split("\n");
    lines.forEach((l, off) => {
      const t = strip(l).trim();
      const m = /^(return|raise|yield)\b\s*(.*)$/.exec(t);
      if (m) outputs.push({ line: start + s.from + off, text: clip(m[2] || (m[1] === "return" ? "nothing" : m[1]), 40), raise: m[1] === "raise" });
    });
    steps.push({
      kind,
      label,
      from: start + s.from,
      to: start + s.to,
      calls: callsIn(s.text),
      exits: kind !== "return" && kind !== "raise" && /^\s*(return|raise)\b/m.test(lines.slice(1).join("\n")),
    });
  }

  // 4. keep it readable: runs of plain assignments become one step, and very long bodies
  //    are folded so the picture stays short
  const merged: Step[] = [];
  for (const s of steps) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === "set" && s.kind === "set" && !s.calls.length && !prev.calls.length) {
      prev.to = s.to;
      prev.label = clip(`${prev.label}, ${s.label.replace(/^set /, "")}`, 34);
    } else merged.push({ ...s });
  }
  while (merged.length > 14) {
    // fold the shortest neighbouring pair
    let best = 0;
    for (let n = 1; n < merged.length - 1; n++) {
      if (merged[n].to - merged[n].from + merged[n + 1].to - merged[n + 1].from < merged[best].to - merged[best].from + merged[best + 1].to - merged[best + 1].from) best = n;
    }
    const a = merged[best];
    const b = merged.splice(best + 1, 1)[0];
    a.to = b.to;
    a.calls = [...new Set([...a.calls, ...b.calls])];
    a.exits ||= b.exits || b.kind === "return" || b.kind === "raise";
    a.label = clip(`${a.label}; ${b.label}`);
  }
  const callees: string[] = [];
  for (const s of merged) for (const c of s.calls) if (!callees.includes(c)) callees.push(c);
  return { inputs, steps: merged, outputs, callees: callees.slice(0, 12) };
}
