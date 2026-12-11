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
  // daytime, earthy: a natural blue sky, sage and moss ground, oak and alabaster, autumn highlights
  light: {
    name: "light",
    skyTop: "#6f9cbf",
    skyHorizon: "#c6d5db",
    ground: "#8d9a6c",
    grass: "#98a679",
    plateTint: 0.12,
    ocean: "#6e93a8",
    street: "#bdb09a",
    highway: "#ab9e86",
    paving: "#d4c9c1",
    plaza: "#c6b9a8",
    lot: "#7d9258",
    yard: "#b6ad9f",
    glass: "#8ea8b2",
    roof: "#6c8846",
    externalBuilding: "#a8a092",
    dimFade: 0.7,
    out: "#3f6a7f",
    in: "#8a4b2a",
    self: "#c98b2b",
    labelInk: "#2e2418",
  },
  // dusk in the forest: lighter than night, so the city stays readable
  dark: {
    name: "dark",
    skyTop: "#2f3d4f",
    skyHorizon: "#66788a",
    ground: "#4a5638",
    grass: "#55623f",
    plateTint: 0.14,
    ocean: "#3c5466",
    street: "#5c564a",
    highway: "#645d50",
    paving: "#5e574d",
    plaza: "#686055",
    lot: "#566b3c",
    yard: "#6a645a",
    glass: "#7d98a6",
    roof: "#62803f",
    externalBuilding: "#8a8478",
    dimFade: 0.7,
    out: "#9cc0cf",
    in: "#d39a6e",
    self: "#e0aa4c",
    labelInk: "#f1e8d8",
  },
};
