// Colours for the two looks of the map. Everything the scene paints comes from here, so the
// dark and light maps stay consistent.

export type ThemeName = "dark" | "light";
export type Shape = "flat" | "sphere";

export interface Theme {
  name: ThemeName;
  background: string;
  ground: string;
  ocean: string; // the globe under the map in sphere view
  street: string;
  highway: string;
  /** How far a district plate's colour is pulled toward the background (0 = full colour). */
  plateFade: number;
  plotFade: number;
  blockFade: number;
  externalBuilding: string;
  /** Colour of everything that is not part of the current selection, mixed into roads. */
  dimFade: number;
  out: string; // calls leaving the selection
  in: string; // calls arriving at the selection
  self: string; // the selection itself
}

export const THEMES: Record<ThemeName, Theme> = {
  dark: {
    name: "dark",
    background: "#0b1020",
    ground: "#0f1629",
    ocean: "#0d1426",
    street: "#1c2438",
    highway: "#2a3550",
    plateFade: 0.9,
    plotFade: 0.68,
    blockFade: 0.55,
    externalBuilding: "#64748b",
    dimFade: 0.86,
    out: "#22d3ee",
    in: "#e879f9",
    self: "#facc15",
  },
  light: {
    name: "light",
    background: "#eef1f5",
    ground: "#e3e8ed",
    ocean: "#dbe3ec",
    street: "#cfd6dd",
    highway: "#b9c2cc",
    plateFade: 0.86,
    plotFade: 0.45,
    blockFade: 0.55,
    externalBuilding: "#aab4be",
    dimFade: 0.85,
    out: "#0369a1",
    in: "#a21caf",
    self: "#a16207",
  },
};
