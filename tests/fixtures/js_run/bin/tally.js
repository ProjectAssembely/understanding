#!/usr/bin/env node
"use strict";
const readline = require("node:readline");
const { Tally } = require("../lib/tally");
const { parseLine } = require("../lib/parse");

/** Read words, count them, print the top ones. */
async function main(argv) {
  const tally = new Tally(Number(argv[0] || 3));
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (line === "quit") break;
    tally.addAll(parseLine(line));
    await pause(1);
  }
  rl.close();
  process.stdin.destroy();
  report(tally);
  return tally.size;
}

function pause(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

const report = (tally) => {
  for (const [word, n] of tally.top()) console.log(`${word} ${n}`);
};

if (require.main === module) {
  main(process.argv.slice(2)).then((n) => console.log(`${n} words`));
}

module.exports = { main };
