import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import nunito from "@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2?url";
import fraunces from "@fontsource-variable/fraunces/files/fraunces-latin-wght-normal.woff2?url";
import federo from "@fontsource/federo/files/federo-latin-400-normal.woff2?url";
import comfortaa from "@fontsource/comfortaa/files/comfortaa-latin-700-normal.woff2?url";

// Bundled so the map looks the same offline. All four are under the SIL Open Font License:
// Nunito for reading, Fraunces (a vintage serif) for names and headings, Federo (art deco
// capitals) for district signs. styles.css asks for Madiosa and Palindrome first, so a machine
// with those installed shows them; they can't be shipped with the page.
for (const [family, url, weight] of [
  ["Nunito Variable", nunito, "200 1000"],
  ["Fraunces Variable", fraunces, "100 900"],
  ["Federo", federo, "400"],
  // the name in the sky: Qurova when installed (it can't be shipped), else this rounded face
  ["Comfortaa", comfortaa, "700"],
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
  return (
    <div
      className="loader"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        load(e.dataTransfer.files[0]);
      }}
    >
      <h1>Understanding</h1>
      <p>Drop an analysis.json here, or pick one:</p>
      <input type="file" accept=".json,application/json" onChange={(e) => load(e.target.files?.[0])} />
      {error && <p className="error">{error}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Loader />
  </StrictMode>,
);
