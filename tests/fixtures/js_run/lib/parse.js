const clean = (word) => word.toLowerCase().replace(/[^a-z]/g, "");

function parseLine(line) {
  if (line.includes("!")) throw new Error("no shouting");
  return line.split(/\s+/).map(clean).filter(Boolean);
}

module.exports = { parseLine, clean };
