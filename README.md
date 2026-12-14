# Understanding

Understanding reads a software project (Python, JavaScript, TypeScript, Go, Rust or Java) and draws it as a city you can walk through, so you can learn how it works before you read it line by line. Modules are cities, functions are buildings, and calls run on roads between them. Pick any place to see what it does, what it calls, what calls it and what it touches outside the program. Every claim points back to a file and line.

![psf/requests as a city on a glass board: each module is a city, each function a building](docs/img/light-overview.jpg)

## Why

Most code is understood by reading it line by line. Understanding gives a higher-level view first: a map of the whole system, with plain explanations of each part that you can open when you need them. The bet is that working with code moves toward a more visual, more abstract layer that is easier to grasp than raw logic.

**Learning a codebase** is its main job: see its shape, follow a call from one end to the other, and read a short, grounded explanation of any part, written for your level.

**Checking a repo before you trust it** comes with it: the same map paints install hooks, hidden code, odd network targets and other signs of malware red, and likely bugs orange.

Nothing from the analyzed repo is installed or run unless you ask for a run.

## What you get

- **The map.** Packages are districts, modules are cities, functions are buildings (taller when called more), and calls are roads. Flat board or globe, day or night. A searchable System tree on the left, and a details panel on the right with the code, its neighbours and its effects.
- **A first look and a tour.** With nothing selected, the panel says what the repo is for, lists its main parts and where to start reading; **Take the tour** walks through it stop by stop.
- **Explanations.** Without AI, each place is described from its docstring and the call graph. With a model (Claude, Claude Code or a local Ollama model), every part gets a short grounded explanation at the level you pick: Simple, Familiar or Expert. **Explain** on a function shows its flow next to its code, with notes on any line or word.
- **Security findings and likely bugs**, each with its rule, severity and exact line.
- **Change impact.** Point it at a diff, a git range or a pull request and the map lights what the change reaches.
- **Dependencies.** Look-alike package names offline; with `--registry`, known vulnerabilities, malware and brand-new packages from PyPI, npm and OSV.
- **Watch it run.** Record a Python or JavaScript/TypeScript run and play it back on the map hop by hop, or run it from the map's sky monitor, in your browser's sandbox or a locked-down container.
- **Saved for later.** Keep places to fix, ideas and questions, and copy them as one ordered work list for an agent.

The [full guide](docs/GUIDE.md) covers each of these in detail, with screenshots and commands.

## How far to trust it

- **Calls.** On three fresh sets of Python code held out until the end (eight repos, each read once), the analyzer named the right function 118 of 122 times (96.7%) and named 86% of the calls a reader could name. On the benchmark it was tuned on, it scores 100% and 95.6%. When it can't prove where a call goes, it leaves the call unnamed rather than guess. JavaScript and TypeScript score 100% and 91.3% on their tuning benchmark, and Go, Rust and Java 100% precision with 85% to 100% recall on 40 call sites each; none of these has a held-out set yet. See [docs/ACCURACY.md](docs/ACCURACY.md).
- **Malware.** On held-out sets from [DataDog's malicious-package dataset](https://github.com/DataDog/malicious-software-packages-dataset), it flagged 92 of 100 malicious PyPI packages (GuardDog: 82) and 0 of 15 good repos (GuardDog: 8); on a later fresh set, 55 of 60 and 5 of 60 popular repos. npm: 62 of 100, most misses being registry spam with no harmful code. See [docs/SECURITY_EVAL.md](docs/SECURITY_EVAL.md).
- **Limits.** No static tool can be right about every call or catch every piece of malware; [docs/LIMITS.md](docs/LIMITS.md) explains why and lists the measured gaps. Findings are reasons to read the code, not verdicts. Repos are capped at 200 text files for now.

## Install and use

Python 3.12 or newer.

```sh
git clone https://github.com/ProjectAssembely/understanding && cd understanding
pip install -e .

understanding analyze owner/repo --open          # analyze a GitHub repo and open the map
understanding analyze --local path/to/dir --open # or a folder on this machine
understanding view analysis.json                 # rebuild the map from an analysis
```

The map is a single HTML file: no server, works offline, safe to share. Set `GITHUB_TOKEN` to raise GitHub's rate limit.

For explanations with a model:

```sh
pip install -e ".[ai]"
understanding serve                              # start screen: pick a model and a repo
understanding serve analysis.json --provider claude-code   # or use your Claude plan, no API key
understanding explain analysis.json --provider ollama      # or a local model, free and private
```

Requests are capped per run and per day, answers are cached, and secrets in the code are masked before anything is sent. The guide's [install section](docs/GUIDE.md#install-and-use-in-detail) has every option and how cost is kept down.

## Roadmap

Done: the Python, JS/TS, Go, Rust and Java adapters with accuracy benchmarks; the city map; explanations at three reader levels; the breakdown view; security and bug rules measured against DataDog's dataset; change impact; dependency and vulnerability checks; recorded and live runs; the first look, guided tour, neighbour mini-map, word meanings and saved tray.

Next:

1. **Test the map on people.** Time a few readers on concrete questions ("where does requests send the request?") with and without the map, and fix what slows them down.
2. **Bigger repos.** Lift the 200-file cap without losing accuracy or speed.
3. **Held-out benchmarks for the other languages**, measured the same way as Python's.

Ideas for later: traces of a whole use case from input to output, other map styles, and branches shown as construction sites. The full plan is in [docs/PLAN.md](docs/PLAN.md).

## Working on it

```sh
pip install -e ".[dev]"
pytest && ruff check .

cd viewer && npm install
npm run dev     # live-reloading viewer; drop an analysis.json on the page
npm test
npm run build   # rebuilds src/understanding/viewer_dist/index.html (commit the result)
```

The analyzer is a pipeline: ingest (read the repo into memory), parse (one adapter per language), resolve (calls and imports, each with a confidence), detect (effects, security and bug rules) and emit (`analysis.json`). The viewer and the explanation layer only read that file. Decorative pieces of the viewer (sky, sound, radio) live in `viewer/src/front-end/`.

## License

Apache-2.0.
