import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FlowGraph } from "./FlowGraph";
import { readFlow } from "./flow";

describe("FlowGraph layout", () => {
  it("puts 'What comes out' below the lowest callee pill when the last step calls many things", () => {
    const src = [
      "def run(layers):",
      "    counts = {}",
      "    for layer in layers:",
      "        a(); b(); c(); d(); e(); f(); g(); h()",
      "    return counts",
    ];
    const flow = readFlow(src, 0);
    const html = renderToStaticMarkup(<FlowGraph flow={flow} picked={null} onPick={() => {}} onHover={() => {}} known={new Map()} />);
    const ys = (re: RegExp) => [...html.matchAll(re)].map((m) => Number(m[1]));
    const outTop = ys(/<text x="28" y="([\d.]+)" class="fl-title">What comes out/g)[0] - 18;
    const pillTops = ys(/<g class="fl-callee[^"]*"><title>[^<]*<\/title><rect x="[\d.]+" y="([\d.]+)"/g);
    expect(pillTops.length).toBeGreaterThan(4);
    expect(Math.max(...pillTops) + 22).toBeLessThanOrEqual(outTop);
  });
});
