// The opening summary: three plain sentences shown when the map loads (what the repo does,
// its main parts, where to start), then faded out. Built from the overview; no model.
import type { CityMap } from "./city";
import type { Index } from "./model";
import { overview } from "./overview";
import { startOf } from "./tour";

const firstSentence = (s: string) => (s.match(/^.*?[.!?](\s|$)/)?.[0] ?? s).trim();
const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…` : s);
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function openingLines(index: Index, map: CityMap, start: string | null): string[] {
  const ov = overview(index, map);
  const repo = index.analysis.repo;
  const what = ov.purpose[0] ? clip(firstSentence(ov.purpose[0])) : null;
  const funcs = map.cities.filter((c) => !c.external).reduce((s, c) => s + c.buildings.length, 0);
  const lines = [what ? `${repo}: ${what}` : `${repo} is ${map.cities.filter((c) => !c.external).length} files and ${funcs} functions.`];
  const parts = ov.parts.filter((p) => p.functions > 0).slice(0, 3);
  if (parts.length > 1) lines.push(`Most of the code lives in ${list(parts.map((p) => p.name))}.`);
  else if (parts.length === 1) lines.push(`Most of the code lives in ${parts[0].name}, ${parts[0].modules} files.`);
  if (start) {
    const name = index.byId.get(start)?.name ?? start;
    const how = startOf(index, map);
    const role = how?.id !== start ? "" : how.how === "entry" ? "where the program starts" : how.how === "door" ? "a front door other programs call" : "the module the rest of the code calls most";
    lines.push(`Start at ${name}, marked by the pin on the map${role ? `: it is ${role}` : ""}.`);
  }
  return lines.slice(0, 3);
}
