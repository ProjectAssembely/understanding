// How much the person knows about code: it sets how much the panels show at once, how plainly
// things are put, and how the AI writes its explanations. Simple hides the numbers and the code
// until asked and says what each kind of thing is; expert opens everything and shows exact names.
import { createContext, useContext } from "react";
import type { Analysis, Explanation } from "./types";

export type Level = "simple" | "familiar" | "expert";

export const LEVELS: { id: Level; label: string; hint: string }[] = [
  { id: "simple", label: "Simple", hint: "Plain words and no jargon, in the panels and in the AI's explanations; code and numbers stay folded until you open them" },
  { id: "familiar", label: "Familiar", hint: "The usual view, for someone who has read some code" },
  { id: "expert", label: "Expert", hint: "Everything open, with exact names and ids; the AI's explanations are terse and technical" },
];

export const LevelContext = createContext<Level>("familiar");
export const useLevel = () => useContext(LevelContext);

/** What each kind of place is, in plain words, for people new to code. */
export const KIND_PLAIN: Record<string, string> = {
  repo: "The whole project: every file of code in it.",
  package: "A folder of code files that belong together.",
  module: "One file of code. On the map it is a block of buildings.",
  class: "A plan for making things of one kind, with the steps that work on them.",
  function: "A named set of steps the computer can follow. Other code asks for it by name (a call).",
  external: "A tool someone else wrote that this project borrows (a library).",
  district: "A big part of the project: a top-level folder of code.",
  road: "Calls from one file to another: the code in one asks the other to do something.",
};

/** The next plainer level, or null at the plainest. "Simpler" on an answer steps down one. */
export function simpler(l: Level): Level | null {
  return l === "expert" ? "familiar" : l === "familiar" ? "simple" : null;
}

export function savedLevel(): Level {
  try {
    const v = localStorage.getItem("understanding.level");
    // earlier names: beginner was simple, standard was familiar
    if (v === "simple" || v === "beginner") return "simple";
    return v === "expert" ? "expert" : "familiar";
  } catch {
    return "familiar";
  }
}

export function storeLevel(l: Level): void {
  try {
    localStorage.setItem("understanding.level", l);
  } catch {
    /* kept for this visit only */
  }
}

// explanations written for a level other than the default; the analysis file keeps only those
// for the default level (familiar)
const byLevel = new Map<string, Explanation>();

/** The explanation of a part already written for this reader level, if there is one. */
export function explanationFor(analysis: Analysis, id: string, level: Level): Explanation | undefined {
  return level === "familiar" ? analysis.explanations?.[id] : byLevel.get(`${level}|${id}`);
}

export function keepExplanation(analysis: Analysis, id: string, level: Level, e: Explanation): void {
  if (level === "familiar") (analysis.explanations ??= {})[id] = e;
  else byLevel.set(`${level}|${id}`, e);
}
