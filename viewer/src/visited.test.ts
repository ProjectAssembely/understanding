import { describe, expect, it } from "vitest";
import { addVisited, VISITED_MAX } from "./visited";

describe("addVisited", () => {
  it("moves a revisited id to the end without duplicates", () => {
    expect(addVisited(["a", "b", "c"], "a")).toEqual(["b", "c", "a"]);
  });
  it("returns the same list when the last id is opened again", () => {
    const l = ["a", "b"];
    expect(addVisited(l, "b")).toBe(l);
  });
  it("keeps only the most recent ids", () => {
    let l: string[] = [];
    for (let i = 0; i < VISITED_MAX + 5; i++) l = addVisited(l, `n${i}`);
    expect(l.length).toBe(VISITED_MAX);
    expect(l[0]).toBe("n5");
  });
});
