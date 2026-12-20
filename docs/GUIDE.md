# Understanding: the full guide

Everything the tool does, in detail. The [README](../README.md) is the short version.

## The map

- **Cities and buildings.** Each package is a district, each module a city, each function or method a building. Taller buildings are called more. Class blocks sit inside their city.
- **Roads are calls.** Select anything to light up what it calls (outgoing) and what calls it (incoming), with slow dashes running from caller to callee. Roads that are used more are drawn heavier, and quiet ones fade when you zoom out.
- **View.** The View menu in the top bar holds the map's shape and its look. Shape: a flat board, or a globe that spins and glides each place you pick to the centre. Look: the **Original** (the default) or **Quiet editorial**, a modern one of warm paper and stone, one clean typeface, flat surfaces, plain labels and no sky decoration. The choice of look is remembered in your browser.
- **Day and night.** In the original look, a calm day map of glass and cream and a night map styled as a space station; in the quiet editorial look, paper by day and warm charcoal at night.
- **Layers.** Imports, outside libraries and findings can each be switched on from the bottom left.
- **System panel.** A searchable tree of the whole repo, grouped by package and module.
- **Details panel.** For the selected place: a summary from the analyzer, its code, what it calls and what uses it, its effects and its findings.

| Day | Night |
| --- | --- |
| ![Session.send selected on the day map](img/light-selected.jpg) | ![Session.send selected on the night map](img/dark-selected.jpg) |

![The day map as a glass globe](img/light-globe.jpg)

## Explanations

Every part can be explained in plain words, kept short, with more on request.

- **Without any AI**, the panel already describes each place from its docstring and the call graph.
- **With a model** (optional), `understanding explain` writes a short explanation of every function, class, module and of the whole system, grounded on the analyzer's facts and the code. Parts open as chips (purpose, inputs, steps, outputs, side effects, what to watch for), and **More context** asks for a wider view.
- **Breakdown.** Press **Explain** on a function to open it next to a picture of how it flows: inputs, each step, what each step calls, and what comes out. Click a step or a line for short notes, or hold Shift and drag over lines to explain them together. Click any word for its meaning, shown right above it, from a built-in glossary and the analyzer, never from the model.

![The breakdown of Session.send: the code, a word's meaning above it, and the flow picture](img/breakdown.jpg)

## Security findings and likely bugs

The analyzer flags what it finds and the map marks it: a red warning sign for a security finding, an orange bug for a likely bug, bigger for more serious ones. Each finding names its rule, its severity and the exact line.

![A known-malicious PyPI package: red signs over code that talks to bare IP addresses](img/findings.jpg)

Security rules cover install-time code in `setup.py`, download-and-run, obfuscated or encoded code, code that acts as soon as it is imported, reads of secrets (SSH keys, cloud credentials, browser data, wallets), odd network targets (Discord and Telegram, request catchers, bare IPs, tunnels), recon, auto-run config (VS Code tasks, risky GitHub workflows, git hooks), hidden text, oversized files and committed binaries. Bug rules cover mutable default arguments, `is` against a literal, asserts on a tuple, duplicate dict keys, `return` in `finally`, bare `except: pass`, unreachable code and silently redefined functions.

Measured against [DataDog's malicious-package dataset](https://github.com/DataDog/malicious-software-packages-dataset) with [GuardDog](https://github.com/DataDog/guarddog) as the baseline (details in [SECURITY_EVAL.md](SECURITY_EVAL.md)):

| Held-out set | Malicious packages caught | Good repos flagged |
| --- | --- | --- |
| Understanding | 92 / 100 | 0 / 15 |
| GuardDog, threat rules | 82 / 100 | 8 / 15 |

On a second set made after the rules were finished, 55 of 60 new malicious packages were flagged, and 5 of 60 popular repos (2 of them plain false alarms); see [LIMITS.md](LIMITS.md).

On 300 popular Python repos, 14 of the 100 held out from tuning were flagged, about half of them for code that deserves a look anyway (tools that talk to bare IP addresses, a security scanner that uses a request catcher). JavaScript and TypeScript get the same treatment plus npm rules (install scripts and what they run, `eval` of decoded text, obfuscators); on held-out sets they caught 62 of 100 malicious npm packages, most misses being registry spam with no harmful code, and flagged 4 of 60 popular JS/TS repos.

No scanner can prove a repo is safe: code fetched at run time, later dependency updates and well-hidden logic can all slip past static rules. Findings are reasons to read the code, not verdicts.

## What a change touches

Point `understanding impact` at a diff and the map shows what it reaches: the functions it edits glow teal, everything that calls them glows paler the further away it is, the calls that carry the change are drawn, and the rest turns to glass. The panel lists the changed places, their callers by distance, the entry points the change reaches (a command, a web route, a script) and any findings on the changed lines.

```sh
understanding analyze --local . -o analysis.json        # analyse the changed code
understanding impact analysis.json --git main..HEAD --open
understanding impact analysis.json --pr owner/repo#12   # or a GitHub pull request
understanding impact analysis.json --diff fix.patch     # or any unified diff
```

![A one-line change to not_shipped: the changed building glows teal, its callers paler, and the panel lists them by distance](img/impact.jpg)

Only `git diff` runs (with external diff tools, textconv and fsmonitor turned off); the repo's code never does. The walk follows calls the analyzer could prove, so a caller it could not name is not listed.

## Dependencies

The analysis lists every package the repo depends on, read from `requirements*.txt`, `pyproject.toml`, `setup.cfg`, `setup.py` and `package.json`, with the exact version installed where the repo says it (an exact pin, or a `package-lock.json`, `poetry.lock`, `uv.lock` or `Pipfile.lock`). It notes (as low) any name one slip away from a popular package, such as `reqeusts` for `requests`. The lists of popular names ship with the tool, so this needs no network.

```sh
understanding analyze owner/repo --registry      # also ask PyPI, npm and OSV about each package
understanding registry analysis.json --open      # or check an analysis you already have
understanding osv-sync                           # optional: keep an offline copy of OSV
understanding registry analysis.json --offline   # use only that copy
```

`--registry` asks pypi.org, registry.npmjs.org and the [OSV](https://osv.dev) database about each package, sending only package names and versions. **Known vulnerabilities**: for every package with an exact version it lists the published advisories (CVE, GHSA, PYSEC) for that version, folds duplicates of the same flaw, rates the finding by the worst one, and names the first release that fixes them all. Packages without a pin or lockfile are checked for malware only, and the summary says how many. All packages go in one batched request, answers are kept for a day and advisory details until OSV changes them, so a second look costs nothing. If api.osv.dev can't be reached (a firewall, no network), it falls back to the offline copy that `osv-sync` keeps: OSV's own published export, downloaded once (about 60 MB on disk for PyPI and npm), then refreshed by fetching only the advisories changed since. It flags known malicious packages and ones npm has taken down for malware (high), look-alikes first published in the last 30 days (high), names that aren't published at all, which anyone could claim (medium), look-alikes with three releases or fewer (medium), and new packages and npm install scripts (low). On the 38 held-out npm malware samples the code rules missed, it caught 8 more (most were already taken down by npm), and it flagged none of 55 popular repos.

## Watch a call

`understanding record` runs a Python or JavaScript/TypeScript program from the repo and records every call into the repo's own code: the order, who called whom, the arguments, what came back or what was raised, and how long each took. On the map, the places the run went through keep their colour, tinted indigo by how much of the time they took; **Run** in the panel plays it one call at a time, drawing each hop, and lists where the time went, the errors that passed through and anything still running when it stopped (where a program hangs).

```sh
understanding record analysis.json --entry list                    # the entry points the analysis found
understanding record analysis.json --entry 1 --open                # run one of them
understanding record analysis.json --timeout 30 -- -m mypkg serve  # or any command, stopped after 30 s
understanding record analysis.json -- scripts/build.py --fast      # a script with its arguments
```

![A recorded run of the analyzer: the places it went through tinted by time, the call playing now named, and the player in the panel](img/watch.jpg)

**This runs the repo's code.** Without `--sandbox` it runs with your permissions, so only do that for code you trust. With `--sandbox` it runs in a throwaway podman or docker container: no network, the repo mounted read-only, no root and no privileges, a small `/tmp`, capped memory, CPU and processes, and a hard stop after 5 minutes (or `--timeout`). The only thing that comes back out is the recording. The container has no network, so it can't install anything: for a repo with dependencies, build an image that has them and pass `--image`.

```sh
understanding record analysis.json --sandbox --entry 1
understanding record analysis.json --sandbox --image my-app-deps:latest -- -m myapp
```

A container is a strong fence, not a perfect one. For code you think is malicious, run the whole thing inside a disposable VM. To record a web route, record the server and send it requests.

**JavaScript and TypeScript** run under Node (22.15 or newer; the sandbox uses `node:22-slim`). Node has nothing like Python's call monitor, so before a run each function on the map gets a few words added around its body that report when it starts, what it was given, what it returned or threw and when it ended, including across `await`, `yield` and `for await`, so calls made after a pause are still credited to the function that made them. Only text is added, never a line break, so line numbers and error messages stay right, and the words go into copies kept outside the repo: Node loads the copies in place of the originals through its module hooks, and the repo is never changed. CommonJS, ES modules and TypeScript (through Node's own type stripping) all work; small anonymous callbacks count as part of the function around them. In the sandbox, a repo that lists packages but has no `node_modules` gets them installed first by `npm install --ignore-scripts --omit=dev` in a separate throwaway container that sees only `package.json` and the lockfile, so no package code runs while installing; the run itself still has no network. Checked on 15 popular JS/TS repos (express, axios, commander, execa, zod, mocha, prettier and others) without running them: 2,950 of their 2,957 mapped functions get marked, and all 1,071 marked files still compile (`benchmark/js/marks.py`).

## The sky monitor: run it and watch it on the board

Far out in the sky beyond the board floats a big monitor that drifts gently and leans toward you as you look around; it holds still while you glide to it or face it. With the live map (`understanding serve`), scroll up with the wheel or two fingers over the sky above the board (or over the monitor): the camera makes one calm glide to face it on its own. Drags never move you there; on the board they just turn the view, and the wheel over the board still zooms. Pick where the program starts, press **Run**, and use it there: what it prints shows on the screen and whatever you type goes to its input. Facing it, scroll down to glide back: each call lights the building it ran in as it happens, and when a step runs code the scanner flagged, that building and every caller back to where the run began turn red, so you can see which of your actions reached it and through which code.

By default the program runs **in your browser**, with nothing to install: Python compiled to WebAssembly ([Pyodide](https://pyodide.org) 0.29, Python 3.13) runs inside a background worker of the map's page. The browser is the sandbox: the program can't touch your files or other programs. Before it starts, the worker installs the packages the repository's manifests ask for at run time (pure-Python wheels from PyPI, plus Pyodide's own builds such as numpy, also when the code imports them without declaring them; installing a wheel runs none of its code), then removes every way the worker has to reach the network (`fetch`, `XMLHttpRequest`, sockets, `importScripts`, nested workers, storage) and the page's security policy blocks `eval`. Pyodide (about 10 MB) comes from its CDN the first time and is cached by the browser after that; `serve --pyodide FOLDER` serves a local copy instead, for offline use. Limits: packages with native code that Pyodide hasn't built won't install, there are no threads, subprocesses or sockets, and it runs slower than native Python.

**JavaScript and TypeScript** entry points (a `bin` command, a `require.main === module` script) also run in your browser by default. The worker gets the same marked copies as a Node run, plus the repo's other text files, all in memory. Before the program starts, it installs the run-time packages straight from the npm registry, at the versions in `package-lock.json` when there is one, otherwise the newest version each range allows. Each download is checked against its integrity hash, no install script runs, and only code and JSON files are kept. Then it removes its own network access, as the Python worker does. A small Node layer provides what programs expect: `require` and `node_modules` lookup (including `exports` maps), ES modules and TypeScript (turned into CommonJS by [Sucrase](https://github.com/alangpierce/sucrase), with line numbers kept), `process`, `console`, timers, stdin, and `fs` over the in-memory files (writes stay in memory). Also included: `path`, `events`, `util`, `readline`, `stream`, `os`, `assert`, `url` and `buffer`. The modules that would reach the network or start programs (`http`, `net`, `child_process` and the rest) still load, so a program that only imports them starts, but calling one of their functions says it isn't available here. This worker is a separate file from the helper with a stricter policy of its own. It is the only place program code may be compiled, it may load no script from anywhere, and it may connect only to the helper and the npm registry. The map page itself still allows no `eval`. Limits: native addons, TypeScript decorators (also unsupported by Node's own type stripping), packages from git or private registries, and anything that needs real files outside the repo or other programs.

For those, pick **full power** on the monitor: the program runs in a throwaway Podman or Docker container with no network, the repository read-only, no privileges, and capped memory and time. `serve --trust-runs` runs those directly on your computer instead, only for code you trust. JavaScript and TypeScript run under real Node there, as described under Watch a call. Either way a run stops after 10 minutes.

## A first look and a guided tour

With nothing selected, the side panel says what the repo is for (from its manifest and README), lists its main parts and suggests where to start reading: the entry points, the module everything leans on, and the main classes. **Take the tour** walks you through it one stop at a time: what it is, each main part, then how it runs, following the calls from where it starts. The map flies to each stop. Use the arrow keys to step and Esc to stop.

**Lesson** in the top bar (or *or as a lesson, full screen* under Take the tour, or ⛶ on the tour card) tells the same story with the map, sky and sound put away: a plain dark board where each idea is drawn stroke by stroke, like a maths explainer video. Only what is new on a slide is drawn; the rest stays where it was, so the trail of the work builds up across the screen as you go. The words come after the drawing. It uses no AI. Arrow keys step, Esc goes back to the map, and *See it on the map* opens the map's tour at the same stop.

The menu in the top bar sets how much you know about code: **Simple**, **Familiar** or **Expert**. Simple puts plain words first: it says what each kind of place is, shows the simplest meaning first when you click a word, and keeps the code and the numbers folded until you open them. Expert opens everything and shows exact ids. With `understanding serve`, the AI also writes for the chosen level: Simple is written for a 10th-grade reader who has never coded (plain words, short sentences, terms explained as they come up), Familiar for someone who has written a little code, and Expert for a comfortable, experienced developer (terse: contracts, data flow, edge cases, performance). Each kind of request has its own guidance per level, so an explanation, a line note, a word, More context, a question and a tour stop each answer the way that level needs. Each level is a separate answer, cached on its own, so switching back costs nothing; only the Familiar answers are saved into the analysis file. If an answer is still hard to follow, press **Simpler** under it: the same explanation or question is answered again one level plainer (Expert, then Familiar, then Simple). It asks only when you press it, and a level already asked comes from the cache.

## Saved for later

While you explore, press **Save** on any place to keep it as something to fix, an idea or a question, with a note. The **Saved** tray orders them bottom-up (what other saved places depend on comes first), adds what the analyzer knows (which tests call it, how many places depend on it, findings, outside effects), and copies one work list you can hand to Claude Code or any other agent.

![The tray: a fix, an idea and a question, each with its place, note and suggestions, and the Copy work list button](img/tray.jpg)

## Accuracy of the map

On the hand-labelled benchmark used while building it (180 call sites across requests, flask, click, httpx, starlette and httpie), the Python adapter named the right function every time it named one, and named 95.6% of the calls a reader could name. That benchmark was also used for tuning, so the honest number comes from code held out until the end: on three fresh sets (eight repos, each read once), it was right 118 of 122 times (96.7%) and named 86% of the calls a reader could name. The JavaScript and TypeScript adapter, on 90 hand-labelled call sites in express, axios and ky, was never wrong and named 91.3%; it has no held-out set yet. Go, Rust and Java, on 40 call sites each from two real repos per language (cobra and fzf, ripgrep and fd, gson and jsoup), were never wrong either and named 100%, 85% and 97.5%. See [ACCURACY.md](ACCURACY.md) and [LIMITS.md](LIMITS.md). When the analyzer can't prove where a call goes, it leaves the call unnamed rather than guess.

## Install and use in detail

Python 3.12 or newer.

```sh
git clone https://github.com/ProjectAssembely/understanding && cd understanding
pip install -e .

understanding analyze owner/repo --open          # analyze a GitHub repo and open the map
understanding analyze --local path/to/dir --open # or a folder on this machine
understanding view analysis.json                 # rebuild the map from an analysis
```

The map is a single HTML file: no server, works offline, safe to share. Set `GITHUB_TOKEN` to raise GitHub's rate limit.

### Explanations with a model (optional)

```sh
pip install -e ".[ai]"

# Claude with your own account
ant auth login                                   # or: export ANTHROPIC_API_KEY=...
understanding explain analysis.json --limit 20   # try 20 functions first
understanding serve analysis.json                # the map with live Explain buttons

# or your own Claude Pro or Max plan, through Claude Code (no API key)
understanding serve analysis.json --provider claude-code

# or a local model with Ollama, free and private
ollama pull qwen2.5-coder:7b
understanding explain analysis.json --provider ollama

# or both: the local model writes functions and line notes for free, Claude the big picture
understanding serve analysis.json --provider hybrid
```

- **Start screen.** `understanding serve` with no analysis opens a start screen: pick how code is explained (Claude is preselected as the recommended choice; Claude through your plan, the mixed local + Claude option and a local-only model are listed when installed; you can name your own model and paste a key), and type a repository to map (owner/name, a GitHub link or a folder). The **Load** button in the top bar brings it back. The repository is read, never run.
- **`serve`** opens the map with a small helper on 127.0.0.1. If it finds no credentials it asks for your API key, which stays in the helper's memory and is never written to disk or into the page. A saved HTML file can't connect anywhere.
- **Claude Code** runs `claude -p` with no tools, no MCP servers, no saved session and no CLAUDE.md (not even your own in your home folder), so it sees only the facts and the code. Thinking is kept as short as with an API key, Claude Code's extra calls (such as naming the session) are off, and the repo outline sits in the cached system prompt, so each request re-reads it at a tenth of the cost. It counts against your plan's limits and is meant for your own use.
- **Repo text is data.** Code is sent to the model as data, and the model is told never to follow instructions found in it.

**Keeping the cost down**

- Functions, classes, modules, line notes and "More context" go to `claude-haiku-5-5`. Only the whole-repo explanation and the reader's own questions go to `claude-sonnet-5-5`, with thinking kept short.
- `--summarize` with `--provider claude` sends each large layer (10 or more requests) as one Message Batch, which costs half as much. Batches usually finish within minutes and at most 24 hours; `--no-batch` sends requests one at a time instead. `--model` picks one model for everything.
- Answers are kept by a fingerprint of the code in `analysis.explain-cache.json`. After a `git pull` and a new analysis, only changed code is explained again.
- Simple code (getters, one-line wrappers, empty functions, short tests) gets an answer from the analyzer with no model call. `--no-shortcuts`, or **Ask the AI** on the card, sends it to the model anyway.
- **What leaves your machine.** Before any request goes to a model, secrets in the code (API keys, tokens, passwords, private keys, credentials in URLs) are replaced with `[secret removed]`, hidden and direction-changing characters are shown as their code points (for example `<U+202E>`), and anything in the code that imitates the prompt's data tags is defanged, so repository text can't pose as instructions (`src/understanding/guard.py`).
- **Usage caps.** By default a run stops at 100 requests or 400,000 tokens, and a day at 300 requests or 1,200,000 tokens. Change them with `--max-requests`, `--max-tokens`, `--daily-requests` and `--daily-tokens`; `0` turns a cap off. Cached answers and word meanings are free, and the page shows what has been used.

