// "Explain it like I'm four": the plainest possible words for a name in the code, shown on
// hover. No jargon, short sentences, built in (never the model).

const WORDS: Record<string, string> = {
  True: "Yes.",
  False: "No.",
  None: "Nothing. An empty spot.",
  and: "Both things have to be true.",
  or: "One of the things has to be true.",
  not: "The opposite.",
  as: "Call it by another name.",
  assert: "Make sure this is true, or stop.",
  async: "This job can wait for slow things without stopping everything.",
  await: "Wait here until the slow thing is done.",
  break: "Stop going round now.",
  class: "A plan for making things of one kind.",
  continue: "Skip to the next go round.",
  def: "Here are steps with a name, so we can use them again.",
  del: "Throw this away.",
  elif: "Or else, if this is true…",
  else: "If not, do this instead.",
  except: "If something went wrong, do this.",
  finally: "Always do this at the end.",
  for: "Do this for each one.",
  from: "Take it from over there.",
  global: "Use the one everyone shares.",
  if: "Only do this when something is true.",
  import: "Bring in tools from somewhere else.",
  in: "Is it inside? Or: go through each one inside.",
  is: "Is it the very same thing?",
  lambda: "Tiny steps with no name.",
  nonlocal: "Use the one from the steps around this.",
  pass: "Do nothing here.",
  raise: "Shout that something went wrong.",
  return: "Give the answer back.",
  try: "Try this. It might go wrong.",
  while: "Keep doing this while it is true.",
  with: "Open it, use it, then close it for me.",
  yield: "Give one thing back, then wait.",
  match: "Which shape is it?",
  case: "If it is this shape…",
  self: "Me: the thing these steps belong to.",
  cls: "My plan: the kind of thing I am.",
  print: "Show words on the screen.",
  len: "How many?",
  range: "Count: 0, 1, 2, 3…",
  list: "A row of things, in order.",
  dict: "A list of names, each with a thing next to it.",
  set: "A bag of things, no doubles.",
  tuple: "A row of things that can't change.",
  str: "Words. Text.",
  int: "A whole number, like 3.",
  float: "A number with a dot, like 2.5.",
  bool: "Yes or no.",
  bytes: "Raw computer stuff.",
  open: "Open a file so we can read or write it.",
  isinstance: "Is it this kind of thing?",
  sorted: "Put them in order.",
  min: "The smallest.",
  max: "The biggest.",
  sum: "Add them all up.",
  any: "Is at least one true?",
  all: "Are they all true?",
  enumerate: "Go through them and count: first, second, third…",
  zip: "Pair them up, two by two.",
  map: "Do the same thing to each one.",
  filter: "Keep only the ones we want.",
  super: "Ask my parent plan to do it.",
  getattr: "Get the part with this name.",
  setattr: "Set the part with this name.",
  hasattr: "Does it have a part with this name?",
  Exception: "Something went wrong.",
  ValueError: "Wrong kind of answer.",
  TypeError: "Wrong kind of thing.",
  KeyError: "That name isn't in the list.",
  IndexError: "There's nothing at that spot.",
  OSError: "The computer couldn't do it (like a missing file).",
};

/** The plainest words for a name, given what the full definition found it to be. */
export function kidWords(token: string, tag: string, thisKind?: string): string {
  if (token in WORDS) return WORDS[token];
  if (tag.startsWith("this ")) return thisKind === "class" ? "The plan we are looking at." : "The steps we are looking at.";
  if (tag === "from a library") return "A tool someone else made, borrowed from a library.";
  if (tag === "a function in this repo") return "Steps with a name, written somewhere else in this project.";
  if (tag === "a class in this repo") return "A plan for making things, written somewhere else in this project.";
  if (tag.endsWith("in this repo")) return "A part of this project, somewhere else.";
  if (tag === "an input") return "Something handed in at the start.";
  if (tag === "a local name") return "A box with a name. It holds something for a little while.";
  if (tag === "an attribute") return "A part that belongs to the thing before the dot.";
  if (tag.startsWith("Python")) return "A word Python already knows.";
  return "A name that comes from somewhere else.";
}
