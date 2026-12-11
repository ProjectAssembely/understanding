# Understanding

An agent that reads a software project and turns it into a visual map you can actually understand: what goes in, what comes out, how the pieces connect, and what a change would affect.

## The idea

Most code is understood by reading blocks of logic line by line. Understanding gives a higher-level view instead: an abstracted map of the system with accurate, precise descriptions of each part. You can feed it a proposed change and see what that change touches.

The bet behind it is that the next phase of computer science moves toward a more abstract, visual layer that is easier to understand than raw logic.

## Starting scope

- Input: a GitHub repository.
- One language first (Python or JavaScript), then expand.
- Small repos first. Accuracy on small projects beats vague coverage of large ones.

## What the map shows

1. **Structure:** files, modules, functions, classes, and how they call each other.
2. **Inputs and outputs:** entry points, CLI args, HTTP routes, files read and written, environment variables.
3. **External effects:** network calls, filesystem access, shell or process execution, install hooks, editor auto-run config.
4. **Change impact:** select or describe a change and highlight everything downstream of it.

## Security view (folded-in feature)

Repo malware scanning was considered as a separate project and folded in here instead. The external-effects layer of the map doubles as a security report. Example: "this postinstall script downloads a file from a 3-day-old domain and runs it, and this module reads ~/.ssh and sends it over the network."

Things the security view should flag:
- Install hooks: `package.json` preinstall/install/postinstall scripts, `setup.py`
- Auto-run config: `.vscode/tasks.json`, git hooks, `Makefile`, `.github/workflows`
- Obfuscation: long base64/hex blobs, `eval`, `exec`, `Function()`, `atob`, download-and-run (`curl ... | sh`, `powershell -enc`)
- Odd network targets: hardcoded IPs, Discord/Telegram webhooks, paste sites, URL shorteners
- Reads of sensitive files: `~/.ssh`, browser profiles, crypto wallets, `.env`
- Committed binaries or large minified files in a source-only project
- Hidden or bidirectional Unicode, code pushed off-screen with whitespace
- Dependency risk: typosquatted or very low-download packages, odd git-URL pins
- Account signals: new account, inflated stars, single giant commit

It should read the repo through the GitHub API without cloning or running anything.

## Landscape (as of Dec 2026)

Existing "paste a URL, get a grade" scanners: codescan.dev, friskit.dev, SafeWeave, Flagrix (CLI, MCP server, browser extension), ghsafe, clonesafe, Insect, repo-tester, Repomancer, OpenSafe. Socket.dev covers dependencies only. Almost all are new, small, and static-only.

Where the gap is:
- **Explaining, not grading.** Nobody visually shows what a repo does. That's this project's edge.
- **Trust.** No tool owns this space yet.
- **Dynamic analysis.** Running installs in a disposable sandbox and watching behavior is rare and hard.
- **Prompt-injection resistance.** Any LLM layer needs deterministic checks underneath, since repos can contain text aimed at fooling AI scanners.

No scanner can prove a repo is safe (runtime-fetched payloads, future dependency updates, logic bombs). The tool should say so honestly.

## Plan

1. Parse one language into a call/dependency graph (tree-sitter or the language's own AST tools).
2. Detect external effects with deterministic rules.
3. Render an interactive graph in the browser.
4. Add LLM-written plain-language summaries per node, grounded in the parsed facts.
5. Add change-impact highlighting.
6. Test against known-malicious and known-good repos, compare with existing scanners, and find what they miss.

## Warning to self

"Accurate descriptions of arbitrary codebases" is a problem large companies are also chasing. Keep v1 small and correct.

## Usage (early)

```sh
pip install -e ".[dev]"
understanding fetch owner/repo            # list what would be analyzed
understanding analyze owner/repo          # write analysis.json for a GitHub repo
understanding analyze --local path/to/dir # or for a folder on this machine
understanding analyze owner/repo --open   # also write analysis.html and open the map
understanding view analysis.json          # rebuild the map from an existing analysis
```

The map is one self-contained HTML file: no server, works offline, safe to share. Each module is a city and each function a building (taller = more calls). Calls between cities run on right-angle roads, one lane per pair of cities, and every call to an outside library takes the highway to the outside district.

### Plain-language explanations (optional)

`understanding explain` adds an explanation to every function, class, module and the whole system. The model is given the analyzer's facts (docstring, what it calls, what calls it, effects) and the code, and writes in the order people learn unfamiliar code: what it is for, where it fits, what goes in, what it does step by step, what comes out and what else it changes, then what to watch for. Functions are explained first, so modules and the system overview can build on them. Tests are skipped unless you pass `--include-tests`, and a re-run only fills in what is missing.

```sh
pip install -e ".[ai]"
ant auth login                                   # or: export ANTHROPIC_API_KEY=... (your own key)
understanding explain analysis.json --limit 20   # try it on 20 functions first
understanding explain analysis.json --html analysis.html
understanding analyze owner/repo --summarize     # analyze and explain in one go

# or use your own Claude Pro or Max plan through Claude Code (no API key):
claude                                           # once: sign in with /login
understanding explain analysis.json --provider claude-code --workers 2

# or run a local model with Ollama, free and private (no key):
ollama pull qwen2.5-coder:7b
understanding explain analysis.json --provider ollama
```

With `--provider claude-code`, each explanation runs `claude -p` on your machine with your own Claude Code sign-in. Claude Code is started with no tools, no MCP servers and no saved session, in an empty folder, so it sees only the analyzer's facts and the code. `ANTHROPIC_API_KEY` is not passed on, so the work goes to your plan and not to an API account. It counts against your plan's usage limits, and a whole repository can use a lot of them: try `--limit 20` first and keep `--workers` low. It is meant for your own use, not as a backend that explains code for other people. By default it uses `haiku` for functions and classes and `sonnet` for modules, the whole system and "More context"; `--model sonnet` (or `opus`, `haiku`) uses one model for everything.

#### Findings on the map

When the analyzer flags something, the map shows it: a red warning sign over a place with a security finding and an orange bug over a likely bug, larger for more serious ones. The **Findings** button at the bottom left turns them on and off. Selecting a place lists its findings, worst first, each with the line it came from, and what the code touches (network, files, programs, settings, input).

#### Live breakdowns

`understanding serve analysis.json` opens the map with a small helper running on this computer (127.0.0.1 only). Select a function or class and press **Explain** to open a breakdown. The code is shown as it is, and beside it a picture of how the function flows: what goes in, each step in order, the functions each step calls and what comes back, and what comes out. Click a step or a line for short notes, or hold Shift and drag over lines to have them explained together. Clicking a word gives its meaning straight away from a built-in glossary and the analyzer, with no model call. For a module or the whole system, **Explain** writes a plain explanation in the side panel. Answers are grounded on the analyzer's facts and cached next to the analysis. `understanding serve analysis.json --provider claude-code` uses your Claude plan instead and never asks for a key. With the default provider, if the helper finds no credentials, the page asks for your API key. The key is held only in the helper's memory and is never written to disk or into the page. A map saved as a plain HTML file cannot connect anywhere.

To keep the cost down:

- Functions and classes go to `claude-haiku-5-5`; modules, the whole system and "More context" go to `claude-sonnet-5-5`. `--model` picks one model for everything.
- Answers are kept by a fingerprint of the code in `analysis.explain-cache.json`. After a `git pull` and a new analysis, only code that changed is explained again.
- Simple code (getters, one-line wrappers, empty functions, short tests) is answered by the analyzer with no model call, marked "analyzer (no AI)". Pass `--no-shortcuts` to send it to the model too, or press "Ask the AI" on one in the map. Local models do reasonably on single functions but write weaker module and system overviews. Code from the repo is sent to the model as data, and the model is told never to follow instructions found in it.

#### Usage caps

`explain`, `analyze --summarize` and `serve` stop asking the model once a cap is reached, so a stray click or a large repo can't use up your plan or your credit. The defaults are 100 requests and 400,000 tokens per run (per `serve` session), and 300 requests and 1,200,000 tokens per day across all runs. Change them with `--max-requests`, `--max-tokens`, `--daily-requests` and `--daily-tokens`; `0` turns a cap off. Cached answers and glossary words are free. The page shows what has been used, and at the cap it says so and keeps showing what is already cached. Daily usage is kept in `~/.local/state/understanding/usage.json` (`%LOCALAPPDATA%\understanding` on Windows).

![psf/requests as a city: modules are cities, functions are buildings, calls run on roads](docs/img/requests-overview.png)
![Session.send selected, with what it calls and what calls it](docs/img/requests-send.png)

### Working on the viewer

```sh
cd viewer && npm install
npm run dev     # live-reloading viewer; drop an analysis.json on the page
npm test        # model tests
npm run build   # rebuilds src/understanding/viewer_dist/index.html (commit the result)
```

Set `GITHUB_TOKEN` to raise GitHub's rate limit. Nothing from the analyzed repo is installed or run.
