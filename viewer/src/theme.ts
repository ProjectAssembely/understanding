// Colours for the two looks of the map. Everything the scene paints comes from here, so the
// dark and light maps stay consistent.

export type ThemeName = "dark" | "light";
export type Shape = "flat" | "sphere";

export interface Theme {
  name: ThemeName;
  /** Sky: top and horizon of the gradient behind the map. */
  skyTop: string;
  skyHorizon: string;
  ground: string; // open land around the districts
  grass: string; // district plates
  plateTint: number; // how much of the district colour shows in its grass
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
  out: string; // calls leaving the selection
  in: string; // calls arriving at the selection
  self: string; // the selection itself
  labelInk: string;
}

export const THEMES: Record<ThemeName, Theme> = {
  // daytime: light blue sky, green land, glass towers
  light: {
    name: "light",
    skyTop: "#6fb7f2",
    skyHorizon: "#d6efff",
    ground: "#7cc35f",
    grass: "#8fd16a",
    plateTint: 0.14,
    ocean: "#4fa3e0",
    street: "#6b7280",
    highway: "#565d69",
    paving: "#e6e2d8",
    plaza: "#d4cfc2",
    lot: "#79c257",
    yard: "#b9c0c8",
    glass: "#5bb4ec",
    roof: "#5fae3e",
    externalBuilding: "#a9b3bd",
    dimFade: 0.75,
    out: "#1565c0",
    in: "#8e24aa",
    self: "#f2b705",
    labelInk: "#1f2933",
  },
  // dusk: the same city after sunset
  dark: {
    name: "dark",
    skyTop: "#0f1d3a",
    skyHorizon: "#2c4a75",
    ground: "#1f3d2a",
    grass: "#2a5236",
    plateTint: 0.16,
    ocean: "#173455",
    street: "#3a4150",
    highway: "#454d5e",
    paving: "#3a3f48",
    plaza: "#464b55",
    lot: "#2f6b3b",
    yard: "#4b525c",
    glass: "#3f86bf",
    roof: "#3f8a4a",
    externalBuilding: "#6b7480",
    dimFade: 0.75,
    out: "#64b5f6",
    in: "#ce93d8",
    self: "#ffd54f",
    labelInk: "#f1f5f9",
  },
};
