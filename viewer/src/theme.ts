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
  // daytime, softened: hazy sky, meadow green, stone paving, pale glass
  light: {
    name: "light",
    skyTop: "#a9c6d6",
    skyHorizon: "#e8ecea",
    ground: "#a3b98e",
    grass: "#afc59a",
    plateTint: 0.12,
    ocean: "#8fb0c0",
    street: "#cdc5b4",
    highway: "#bfb6a3",
    paving: "#e2dbcd",
    plaza: "#d5ccbb",
    lot: "#97b582",
    yard: "#c4c0b8",
    glass: "#9dbccb",
    roof: "#86a872",
    externalBuilding: "#bcb7ad",
    dimFade: 0.72,
    out: "#3f6f86",
    in: "#85618a",
    self: "#c4a23e",
    labelInk: "#3a3125",
  },
  // dusk: the same city in the evening
  dark: {
    name: "dark",
    skyTop: "#1c2333",
    skyHorizon: "#46506a",
    ground: "#2f3b2b",
    grass: "#384733",
    plateTint: 0.14,
    ocean: "#2a3a4a",
    street: "#3f3c36",
    highway: "#47433c",
    paving: "#45413a",
    plaza: "#504b43",
    lot: "#3d5435",
    yard: "#55524c",
    glass: "#5f8193",
    roof: "#4f6f45",
    externalBuilding: "#76726a",
    dimFade: 0.72,
    out: "#93b6c6",
    in: "#c3a5c6",
    self: "#d4b56a",
    labelInk: "#efe6d6",
  },
};
