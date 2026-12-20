// Colours for the two looks of the map. Everything the scene paints comes from here, so the
// dark and light maps stay consistent.
import { LOOK_THEMES, type LookName } from "./looks";

export type ThemeName = "dark" | "light";
export type Shape = "flat" | "sphere";

export interface Theme {
  name: ThemeName;
  /** Sky: top and horizon of the gradient behind the map. */
  skyTop: string;
  skyHorizon: string;
  ground: string; // open land around the districts
  grass: string; // district plates
  /** What faded roads and buildings blend toward, when the ground is textured. */
  fade?: string;
  plateTint: number; // how much of the district colour shows in its grass
  /** No land: the board and the district plates are see-through glass. */
  glassBoard?: boolean;
  ocean: string; // the globe under the map in sphere view
  street: string;
  highway: string;
  paving: string; // a module's plot
  plaza: string; // a class block
  lot: string; // the green lot under each building
  yard: string; // lots in the outside-libraries district
  glass: string;
  roof: string; // roof gardens
  externalBuilding: string;
  /** How far roads not in the selection fade toward the ground (0 = not at all). */
  dimFade: number;
  /** How far a visited building fades toward the background. */
  visitedFade: number;
  /** How strongly a flagged building glows in its finding's colour. */
  findingGlow: number;
  out: string; // calls leaving the selection
  in: string; // calls arriving at the selection
  self: string; // the selection itself
  change: string; // code a diff changed (impact view); what depends on it is a paler tint
  run: string; // a recorded run (watch a call): where time went, and the call playing now
  labelInk: string;
  /** Dark mode's space-station look: a starry sky, plated decks and lit trenches. */
  station?: boolean;
  trenchLight?: string;
}

export const THEMES: Record<ThemeName, Theme> = {
  // daytime, earthy: a natural blue sky, sage and moss ground, oak and alabaster, autumn highlights
  light: {
    name: "light",
    skyTop: "#6f9cbf",
    skyHorizon: "#b8d4e6",
    ground: "#8fd0e6",
    grass: "#cdebf4",
    fade: "#b8d4e6",
    plateTint: 0.18,
    glassBoard: true,
    ocean: "#7fd2ea",
    street: "#7c6a48",
    highway: "#8a7550",
    paving: "#d2bf94",
    plaza: "#c2a777",
    lot: "#efe7d7",
    yard: "#e2d8c3",
    glass: "#7fa6bf",
    roof: "#a9cfdc",
    externalBuilding: "#8f7a5c",
    dimFade: 0.7,
    visitedFade: 0.4,
    findingGlow: 0.6,
    out: "#3f6a7f",
    in: "#8a4b2a",
    self: "#c98b2b",
    change: "#2f8f7f",
    run: "#5a62b8",
    labelInk: "#2e2418",
  },
  // a space station at night: dark steel decks with plating seams, trenches between the
  // districts with a cool light running down them, stars overhead
  dark: {
    name: "dark",
    skyTop: "#03050a",
    skyHorizon: "#16203a",
    ground: "#24272e",
    grass: "#31353d",
    plateTint: 0.1,
    ocean: "#20242b",
    street: "#14171c",
    highway: "#0f1216",
    paving: "#4a515b",
    plaza: "#555d68",
    lot: "#3e444d",
    yard: "#33373e",
    glass: "#7fa6c8",
    roof: "#5e6875",
    externalBuilding: "#4d535c",
    dimFade: 0.7,
    visitedFade: 0.4,
    findingGlow: 0.6,
    out: "#8fd0ff",
    in: "#ffb37a",
    self: "#ffd27a",
    change: "#5fe3c6",
    run: "#a3a9ff",
    labelInk: "#e8eef6",
    station: true,
    trenchLight: "#5fb6ec",
  },
};

/** The theme with a look's colours laid over it (looks.ts). */
export function themeFor(name: ThemeName, look: LookName = "original"): Theme {
  const over = LOOK_THEMES[look][name];
  return Object.keys(over).length ? { ...THEMES[name], ...over } : THEMES[name];
}
