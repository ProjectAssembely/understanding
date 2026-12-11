// How much the person knows about code: it sets how much the panels show at once and how
// plainly things are put. Beginner hides the numbers and the code until asked and says what
// each kind of thing is; expert opens everything and shows exact names.
import { createContext, useContext } from "react";

export type Level = "beginner" | "standard" | "expert";

export const LEVELS: { id: Level; label: string; hint: string }[] = [
  { id: "beginner", label: "New to code", hint: "Plain words first; code and numbers stay folded until you open them" },
  { id: "standard", label: "Some code", hint: "The usual view" },
  { id: "expert", label: "Expert", hint: "Everything open, with exact names and ids" },
];

export const LevelContext = createContext<Level>("standard");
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

export function savedLevel(): Level {
  try {
    const v = localStorage.getItem("understanding.level");
    return v === "beginner" || v === "expert" ? v : "standard";
  } catch {
    return "standard";
  }
}

export function storeLevel(l: Level): void {
  try {
    localStorage.setItem("understanding.level", l);
  } catch {
    /* kept for this visit only */
  }
}
