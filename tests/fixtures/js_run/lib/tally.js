"use strict";

class Tally {
  constructor(keep) {
    this.keep = keep;
    this.counts = new Map();
  }

  add(word) {
    this.counts.set(word, (this.counts.get(word) || 0) + 1);
  }

  addAll(words) {
    words.forEach((w) => this.add(w));
  }

  get size() {
    return this.counts.size;
  }

  *top() {
    const sorted = [...this.counts].sort((a, b) => b[1] - a[1]);
    yield* sorted.slice(0, this.keep);
  }
}

module.exports = { Tally };
