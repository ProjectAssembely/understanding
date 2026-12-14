import { greet } from "./greet.js";

export async function run(name) {
  const text = await greet(name);
  console.log(text);
  return text;
}

await run(process.argv[2] ?? "world");
