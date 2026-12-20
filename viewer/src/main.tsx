import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Start } from "./Start";
import "./styles.css";
import "./editorial.css";
import nunito from "@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2?url";
import fraunces from "@fontsource-variable/fraunces/files/fraunces-latin-wght-normal.woff2?url";
import federo from "@fontsource/federo/files/federo-latin-400-normal.woff2?url";
import geist from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url";

// Bundled so the map looks the same offline. All are under the SIL Open Font License: Nunito
// for reading, Fraunces (a vintage serif) for names and headings, Federo (art deco capitals)
// for district signs, and Geist (a plain modern sans) for the quiet editorial look. styles.css
// asks for Madiosa and Palindrome first, so a machine with those installed shows them; they
// can't be shipped with the page.
for (const [family, url, weight] of [
  ["Nunito Variable", nunito, "200 1000"],
  ["Fraunces Variable", fraunces, "100 900"],
  ["Federo", federo, "400"],
  ["Geist", geist, "100 900"],
] as const) {
  try {
    const face = new FontFace(family, `url("${url}") format("woff2")`, { weight });
    document.fonts.add(face);
    face.load().catch(() => undefined);
  } catch {
    /* old browsers keep the system font */
  }
}
import type { Analysis } from "./types";
import { savedLook } from "./looks";


// the start screen shows before the map has set the look: use the one the reader chose last
try {
  document.documentElement.dataset.theme = localStorage.getItem("understanding.look") === "dark" ? "dark" : "light";
} catch {
  document.documentElement.dataset.theme = "light";
}
document.documentElement.dataset.look = savedLook();

function readEmbedded(): Analysis | null {
  const el = document.getElementById("understanding-data");
  if (!el?.textContent) return null;
  try {
    return JSON.parse(el.textContent) as Analysis | null;
  } catch {
    return null;
  }
}

function Loader() {
  const [analysis, setAnalysis] = useState<Analysis | null>(readEmbedded);
  const [error, setError] = useState<string | null>(null);
  if (analysis) return <App analysis={analysis} />;

  const load = async (file: File | undefined) => {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()) as Analysis;
      if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) throw new Error("not an analysis.json");
      setAnalysis(data);
    } catch (e) {
      setError(String(e));
    }
  };
  // nothing to show yet: the start screen picks a model and a repository (or a saved file)
  return (
    <>
      <Start onFile={load} />
      {error && <p className="error start-error">{error}</p>}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Loader />
  </StrictMode>,
);
