import type { Flow, Step } from "./flow";

const W = 440;
const SX = 128; // the spine
const BW = 200; // step box width
const BH = 30;
const GAP = 18;
const CX = 312; // callee pills
const CW = 120;

const ICON: Record<Step["kind"], string> = {
  branch: "?",
  loop: "↻",
  guard: "⛨",
  with: "⧉",
  set: "=",
  do: "▸",
  return: "↩",
  raise: "!",
};

function shape(s: Step, x: number, y: number) {
  const l = x - BW / 2;
  if (s.kind === "branch") {
    const k = 12;
    return <polygon points={`${l + k},${y} ${l + BW - k},${y} ${l + BW},${y + BH / 2} ${l + BW - k},${y + BH} ${l + k},${y + BH} ${l},${y + BH / 2}`} />;
  }
  const rx = s.kind === "set" || s.kind === "return" || s.kind === "raise" ? BH / 2 : 7;
  return <rect x={l} y={y} width={BW} height={BH} rx={rx} />;
}

/**
 * The function as a picture: what goes in at the top, each step of its body down the middle,
 * the functions each step calls off to the right (with the result coming back), and what comes
 * out at the bottom. Dots drift down the path the data takes. Click a step to see its lines.
 */
export function FlowGraph({
  flow,
  picked,
  onPick,
  onHover,
  known,
}: {
  flow: Flow;
  picked: number | null;
  onPick: (i: number) => void;
  onHover: (i: number | null) => void;
  /** Callee names the analyzer resolved, with what they are, for the hover text. */
  known: Map<string, string>;
}) {
  // inputs as chips, wrapped onto rows
  const chips: { name: string; x: number; y: number; w: number }[] = [];
  let cx = 16;
  let cy = 30;
  for (const name of flow.inputs.length ? flow.inputs : ["(nothing)"]) {
    const w = Math.min(150, 16 + name.length * 7.4);
    if (cx + w > W - 16) {
      cx = 16;
      cy += 28;
    }
    chips.push({ name, x: cx, y: cy, w });
    cx += w + 8;
  }
  const inBottom = cy + 22;
  let y = inBottom + GAP + 6;
  const ys = flow.steps.map(() => {
    const at = y;
    y += BH + GAP;
    return at;
  });
  // callee pills beside the first step that calls them, never overlapping
  const calleeY = new Map<string, number>();
  let last = -Infinity;
  flow.steps.forEach((s, i) => {
    for (const c of s.calls) {
      if (calleeY.has(c) || !flow.callees.includes(c)) continue;
      const want = Math.max(ys[i] + 2, last + 30);
      calleeY.set(c, want);
      last = want;
    }
  });
  // "What comes out" sits below the last step and below the lowest callee pill, so a step
  // with many calls never runs its pills into it
  const outTop = Math.max(y + 4, last + 22 + GAP);
  const outs = flow.outputs.length ? flow.outputs : [{ line: 0, text: "nothing (returns None)", raise: false }];
  const outBottom = outTop + 26 + outs.length * 22;
  const H = outBottom + 12;
  const spine = `M ${SX} ${inBottom} L ${SX} ${outTop}`;
  const dur = Math.max(6, flow.steps.length * 1.4);

  return (
    <svg className="flow" viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="How this function flows">
      <defs>
        <marker id="fl-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" className="fl-arrowhead" />
        </marker>
      </defs>

      {/* in */}
      <text x={16} y={18} className="fl-title">What goes in</text>
      {chips.map((c) => (
        <g key={c.name} className="fl-in">
          <rect x={c.x} y={c.y} width={c.w} height={22} rx={11} />
          <text x={c.x + c.w / 2} y={c.y + 15} textAnchor="middle">{c.name.length > 19 ? `${c.name.slice(0, 18)}…` : c.name}</text>
        </g>
      ))}

      {/* the spine, with arrows between steps */}
      <path d={spine} className="fl-spine" />
      {ys.map((sy, i) => (
        <line key={i} x1={SX} y1={sy - GAP + 2} x2={SX} y2={sy - 1} className="fl-step-arrow" markerEnd="url(#fl-arrow)" />
      ))}
      <line x1={SX} y1={outTop - GAP + 4} x2={SX} y2={outTop - 1} className="fl-step-arrow" markerEnd="url(#fl-arrow)" />

      {/* calls out to the right, results back */}
      {flow.steps.map((s, i) =>
        s.calls
          .filter((c) => calleeY.has(c))
          .map((c) => {
            const y0 = ys[i] + BH / 2;
            const y1 = calleeY.get(c)! + 11;
            const out = `M ${SX + BW / 2} ${y0 - 4} C ${SX + BW / 2 + 40} ${y0 - 4}, ${CX - 40} ${y1 - 4}, ${CX} ${y1 - 4}`;
            const back = `M ${CX} ${y1 + 4} C ${CX - 40} ${y1 + 4}, ${SX + BW / 2 + 40} ${y0 + 4}, ${SX + BW / 2} ${y0 + 4}`;
            return (
              <g key={`${i}-${c}`} className={`fl-call${picked === i ? " on" : ""}`}>
                <path d={out} className="fl-call-out" markerEnd="url(#fl-arrow)" />
                <path d={back} className="fl-call-back" markerEnd="url(#fl-arrow)" />
                <circle r={2.6} className="flow-dot fl-dot-out">
                  <animateMotion dur="5s" repeatCount="indefinite" begin={`${(i * 0.9) % 5}s`} path={out} />
                </circle>
                <circle r={2.6} className="flow-dot fl-dot-back">
                  <animateMotion dur="5s" repeatCount="indefinite" begin={`${((i * 0.9) % 5) + 2.5}s`} path={back} />
                </circle>
              </g>
            );
          }),
      )}
      {[...calleeY].map(([c, cy2]) => (
        <g key={c} className={`fl-callee${known.has(c) ? " known" : ""}`}>
          <title>{known.get(c) ?? `${c}: not resolved by the analyzer (a library or a dynamic call)`}</title>
          <rect x={CX} y={cy2} width={CW} height={22} rx={5} />
          <text x={CX + 8} y={cy2 + 15}>{c.length > 15 ? `${c.slice(0, 14)}…` : c}</text>
        </g>
      ))}

      {/* early exits: a step that can leave the function from inside */}
      {flow.steps.map((s, i) =>
        s.exits ? (
          <path
            key={`x${i}`}
            className="fl-exit"
            d={`M ${SX - BW / 2} ${ys[i] + BH / 2} C ${SX - BW / 2 - 30} ${ys[i] + BH / 2}, ${SX - BW / 2 - 30} ${outTop + 14}, ${SX - BW / 2 + 6} ${outTop + 14}`}
            markerEnd="url(#fl-arrow)"
          />
        ) : null,
      )}

      {/* the steps */}
      {flow.steps.map((s, i) => (
        <g
          key={i}
          className={`fl-step k-${s.kind}${picked === i ? " on" : ""}`}
          onClick={() => onPick(i)}
          onMouseEnter={() => onHover(i)}
          onMouseLeave={() => onHover(null)}
        >
          <title>{`Lines ${s.from}${s.to > s.from ? `–${s.to}` : ""}: click to see them`}</title>
          {shape(s, SX, ys[i])}
          <text x={SX - BW / 2 + 14} y={ys[i] + 19} className="fl-icon">{ICON[s.kind]}</text>
          <text x={SX - BW / 2 + 30} y={ys[i] + 19.5}>{s.label.length > 25 ? `${s.label.slice(0, 24)}…` : s.label}</text>
        </g>
      ))}

      {/* out */}
      <g className="fl-out">
        <rect x={16} y={outTop} width={W - 32} height={outBottom - outTop} rx={10} />
        <text x={28} y={outTop + 18} className="fl-title">What comes out</text>
        {outs.map((o, i) => (
          <text key={i} x={28} y={outTop + 40 + i * 22} className={o.raise ? "fl-raise" : undefined}>
            {o.raise ? "stops with " : "returns "}
            <tspan className="fl-code">{o.text}</tspan>
            {o.line ? <tspan className="fl-line">{`  line ${o.line}`}</tspan> : null}
          </text>
        ))}
      </g>

      {/* data drifting down the path, slowly */}
      {[0, 0.5].map((k) => (
        <circle key={k} r={3.4} className="flow-dot fl-dot">
          <animateMotion dur={`${dur}s`} repeatCount="indefinite" begin={`${k * dur}s`} path={spine} />
        </circle>
      ))}
    </svg>
  );
}
