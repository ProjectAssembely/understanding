import { describe, expect, it } from "vitest";
import { dwell, fmtTime, ownTimes } from "./trace";
import type { Trace } from "./types";

const trace: Trace = {
  command: ["run.py"],
  outcome: "finished",
  duration_us: 1000,
  dropped: 0,
  unnamed: 0,
  calls: [
    { node: "m:main", file: "m.py", name: "main", parent: null, t: 0, dt: 1000, args: "" },
    { node: "m:slow", file: "m.py", name: "slow", parent: 0, t: 10, dt: 700, args: "n=1" },
    { node: "m:fast", file: "m.py", name: "fast", parent: 1, t: 20, dt: 100, args: "" },
  ],
};

describe("trace", () => {
  it("counts each call's own time without the calls it made", () => {
    expect(ownTimes(trace)).toEqual([300, 600, 100]);
  });
  it("writes durations for people", () => {
    expect(fmtTime(850)).toBe("850 µs");
    expect(fmtTime(12_300)).toBe("12 ms");
    expect(fmtTime(1_400_000)).toBe("1.40 s");
  });
  it("lingers longer on longer calls, within bounds", () => {
    expect(dwell(10)).toBeLessThan(dwell(1_000_000));
    expect(dwell(1e12)).toBeLessThanOrEqual(1460);
    expect(dwell(1_000, 2)).toBe(dwell(1_000) / 2);
  });
});
