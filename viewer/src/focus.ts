// Focus: a calmer map for learning. Material that is interesting but says nothing about the code
// competes for the attention the code needs, and that costs beginners most (Mayer's coherence
// principle). So focus puts away the sky's decoration and the background sound, and keeps the
// Less view, where picking a place fades what it doesn't touch. Nothing is removed for good: the
// top bar's Focus button turns it all back.
import type { Level } from "./level";

export const FOCUS_KEY = "understanding.focus";
/** What the person chose ("on" or "off"), or "" if they never chose. */
export type FocusChoice = "on" | "off" | "";

export function readFocusChoice(raw: string | null): FocusChoice {
  return raw === "on" || raw === "off" ? raw : "";
}

/** Is focus on? The person's own choice wins; until they make one, it is on for people new to
 *  code (the Simple level) and off otherwise. */
export function focusOn(choice: FocusChoice, level: Level): boolean {
  return choice ? choice === "on" : level === "simple";
}
