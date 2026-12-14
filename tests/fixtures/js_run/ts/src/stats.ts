export function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export class Stats {
  constructor(public values: number[]) {}

  max(): number {
    return Math.max(...this.values);
  }
}
