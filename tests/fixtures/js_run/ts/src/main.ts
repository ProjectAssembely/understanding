import { mean, Stats } from "./stats";

export function main(args: string[]): number {
  const s = new Stats(args.map(Number));
  console.log(`mean ${mean(s.values)}`);
  return s.max();
}
