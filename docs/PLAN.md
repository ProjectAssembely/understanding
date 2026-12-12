# Understanding build plan

_Synced from the working plan doc on 2026-12-10._

## What v1 is

v1 takes a public GitHub repo of up to about 200 Python files, reads it through the GitHub API without running anything, and shows a browser map of its modules, functions, inputs, outputs and external effects, with every claim pointing at a file and line.

In v1:

- One language: Python.
- Static analysis only. Nothing from the repo is installed or executed.
- Deterministic facts first. The LLM only rewords facts the parser already found.
- A security view that lists flagged effects with evidence, never a "safe" grade.

Not in v1: JavaScript, private repos, dynamic sandboxing, monorepos, a hosted service with accounts, editing code from the map.

Understanding is headed for an open-source release that may grow into a product. Its main value is the visual breakdown, so the viewer gets as much weight as the analyzer.

Starting with one language is about accuracy, not about how fast code gets written. Code can be produced quickly; what is slow is proving that the map is right. Each language's parser has to be checked against repos whose answers are known, and a map that is wrong in five languages is worse than one that is right in one. The core, schema and viewer are built language-neutral from day one, so adding a language means adding one parser, not rebuilding the product.

## Decisions to make first

These are recommendations. Each one can change, but the build needs an answer before M1.

| Decision | Recommendation | Why |
| --- | --- | --- |
| First language | Python | The stdlib `ast` module parses Python exactly, with no extra grammar to maintain. PyPI malware (setup.py payloads) gives the security view real targets. JavaScript follows via tree-sitter. |
| Analyzer language | Python 3.12+ | Same language as the first target, and `ast` comes free. |
| How repo code is read | GitHub REST API: the git tree, then the tarball held in memory | One request for the whole tree, nothing written to disk, nothing executed. |
| Call graph approach | Own resolver over `ast`, with a confidence level on each edge | Off-the-shelf call-graph tools for Python are unmaintained or heavy. Honest confidence beats a confident wrong edge. |
| Output format | One JSON file per analysis, following a versioned schema | The viewer, the LLM layer and tests all read the same file. |
| Viewer | Static web page: React plus Cytoscape.js with the ELK layout | Handles a few thousand nodes, supports grouping by module, no backend needed. |
| First interface | A CLI: `understanding analyze owner/repo` writes the JSON and opens the viewer | Fastest loop. A web service comes later. |
| LLM | Claude via the Anthropic API, only in M5 | Kept out of the core so the facts stand without it. |
| License | Apache-2.0 (decided) | Permissive with a patent grant; fits a possible product. |

**Built to expand to any repo.** Each language is an adapter that turns source files into the shared schema. The resolver, the rules that don't depend on language (install hooks, auto-run config, hidden text, network targets), the LLM layer and the viewer never see language-specific syntax. Python uses `ast`; JavaScript, TypeScript, Go and others will use tree-sitter grammars behind the same adapter interface.

## Architecture

The analyzer is a straight pipeline of five stages, each reading the previous stage's output, so each can be tested alone.

1. **Ingest.** Resolve `owner/repo@ref` to a commit SHA, fetch the tree, pull files into memory. Limits: 200 files, 1 MB per file, binaries listed but not parsed. Also fetch repo metadata (account age, stars, commit count) for the account signals.
2. **Parse.** Run `ast` on each `.py` file. Record modules, classes, functions, imports, call sites, decorators, string literals. Files that fail to parse are reported, not skipped silently.
3. **Resolve.** Turn imports and call sites into edges. Each edge gets a confidence: `exact` (direct name or import), `likely` (method on a known class), `unknown` (dynamic: `getattr`, callbacks).
4. **Detect.** Run deterministic rules over the parsed facts and the non-Python files (`setup.py`, `pyproject.toml`, `.github/workflows`, `.vscode`, `Makefile`). Each rule emits findings with evidence.
5. **Emit.** Write `analysis.json`. The viewer and the LLM layer only read this file.

### Graph schema (draft, v0)

| Object | Key fields |
| --- | --- |
| Node | `id`, `kind` (repo, module, class, function, external), `name`, `path`, `line_start`, `line_end`, `parent` |
| Edge | `from`, `to`, `kind` (imports, calls, defines, reads, writes, network), `confidence`, `evidence` |
| Effect | `node`, `category` (fs, network, process, env, install\_hook, autorun, obfuscation), `detail`, `evidence` |
| Finding | `rule_id`, `severity` (info, low, medium, high), `message`, `evidence[]` |
| Evidence | `path`, `line`, `snippet` (at most 3 lines), `commit_sha` |
| Summary (M5) | `node`, `text`, `cites[]` (the facts it was built from), `model` |

Every effect and finding must carry evidence. Anything without a file and line does not go in the file.

## Milestones

Ten milestones, in order. The viewer comes right after the structure graph, because it is the main benefit and should shape everything after it. A milestone is done only when its exit check passes on the test repos, not when the code exists.

1. **M0 Repo setup.** README, license, `pyproject.toml`, `src/understanding/`, pytest, ruff, GitHub Actions CI.
   - Exit: `pytest` and `ruff` pass in CI on an empty package.
2. **M1 Ingest and adapter interface.** `understanding fetch owner/repo` pulls a repo through the API into memory. Define the language adapter interface and the v0 schema.
   - Exit: fetches 5 test repos, respects the limits, uses a `GITHUB_TOKEN` when set, writes nothing to disk except the output.
3. **M2 Structure graph (Python adapter).** Parse and resolve Python into nodes and edges.
   - Exit: on 3 hand-labeled small repos, at least 95% of `exact` call edges are correct and the misses are listed.
4. **M3 Viewer.** A web page that loads `analysis.json` and lets you zoom from repo to package to module to function, collapsing what you aren't looking at, so a 2,000-node repo stays readable. Click any node for its facts and source lines.
   - Exit: a person new to a 50-file repo can explain what it does and where it starts in under 5 minutes.
5. **M4 Inputs, outputs and effects.** Detect entry points (`__main__`, console scripts, argparse/click, Flask/FastAPI routes), env vars, file and network access, subprocess, and the security rules below. Show them as an inputs/outputs layer and an effects panel in the viewer.
   On the map, suspicious or malicious code is painted **red** and likely bugs **orange**, so a repo can be scanned by eye; red and orange are reserved for findings and used nowhere else in the viewer.
   - Exit: every rule has a passing test and a non-matching test; zero findings without evidence.
   - Status: analyzer side done (effects, entry points, 11 security rules, 8 bug rules). Measured in `docs/SECURITY_EVAL.md`: 92 of 100 held-out malicious packages caught, 0 of 15 held-out good repos flagged. Viewer side (red and orange on the map, inputs/outputs layer) next.
6. **M5 Plain-language summaries.** The viewer already explains every layer from docstrings and call-graph facts, with no model. M5 adds an opt-in `understanding explain` step (also `analyze --summarize`), with a pluggable model: Claude with the user's own credentials, a local Ollama model, or none. Grounded on the parsed facts and source, it explains each layer in reading order (purpose, where it fits, inputs, steps, outputs and effects, watch for), bottom-up so overviews build on their parts. First version landed in PR 11; still to do: an evaluation of explanation accuracy against hand-checked samples, and a Batches option for big repos.
   - Exit: each summary cites its facts; a spot check of 50 finds no claim the facts don't support; repo text is passed as data and an injection test repo does not change the output.
7. **M6 Change impact.** Take a diff or PR, map changed lines to functions, walk callers upward, highlight the reach.
   - Exit: on 10 real PRs, the highlighted set includes every function the PR's tests touch.
8. **M7 Evaluation.** Run the corpus below and compare with existing scanners.
   - Exit: a written results table: what Understanding caught, missed and falsely flagged.
9. **M8 Second language.** JavaScript/TypeScript through tree-sitter, plus the npm rules (install scripts, `Function()`, `atob`).
   - Exit: the same 95% check passes on 3 labeled JS repos, with no change to the viewer.
10. **M9 Watch a call (dynamic, in the VM).** Run an entry point the repo provides inside the sandbox, record each call with its arguments, return values, exceptions and timings, and replay it on the map hop by hop, so you can see where data changes, where it slows and where it fails or hangs.
   - Exit: on 3 repos, a recorded run replays with every hop matching the static map or flagged as dynamic dispatch.

## Future ideas

Not scheduled. Ideas from the person to revisit once the milestones above are further along.

- **Guided tour and use-case traces.** A walk through the repo's streets in reading order, stopping at each main part with its explanation. Grown out to whole executions: pick a use case and follow it from the user's input, through every function it passes, to what comes back, so a reviewer can see a change's path from start to finish and spot where it gets caught or where the logic goes wrong. The static version follows the call graph; the full version builds on M9's recorded runs.
- **Map wraps.** Alternative looks for the same city, such as a space station, a western town or a sleek minimal style.
- **Whole-repo overview by default.** With nothing selected, the side panel explains the whole repository: what it is for, its main parts and where to start reading.
- **Skill levels.** A setting from beginner to advanced that changes how deep explanations go, how much jargon they use and how much the screen shows at once, for people who know nothing about code through to experts.
- **Explain it like I'm four.** In the Explain views, hovering over a name gives a very simple definition, in the plainest words possible (pairs with the beginner level).
- **Neighbourhood mini-map.** Hovering over a class or function shows a small map of the parts around it and how it talks to them.
- **Saved-for-later tray.** A side catalogue where the user saves things ("save that") while exploring: parts to fix, ideas to add, questions. Later the whole tray can be handed to an agent to work through, grouped and ordered so the work is done as efficiently as possible, with suggestions of what to fix or add.
- **Branches as construction sites.** Show a branch's new or changed code as places under construction on the map, so you can see where work is happening before it merges.
- **Sky monitor: watch the repo run, traced on the board (future, not scheduled).** A screen hangs in the sky above the board, linked to it. Looking up glides the camera to face the screen head on; looking down glides back to the board. The screen shows the repo running inside the VM sandbox (M9's sandbox, never on the user's own machine), and the user can use the program there. Each action they take is traced across the board as it happens, building by building. When a step trips a malicious-code or bug finding, the path lights red on the board, back to where it came from in the repository, so the user can reverse engineer behaviour visually: do something on screen, see exactly which code did it. Builds on watch-a-call recording, the sandbox launcher and findings mode; needs a sandbox machine the user sets up.

## Security rules for v1

v1 ships the rules that apply to Python repos; the npm rules from the README wait for JavaScript support.

| Rule | What it matches | Severity |
| --- | --- | --- |
| Install-time code | `setup.py` doing anything beyond `setup()`: network, subprocess, file writes; custom `cmdclass`; odd build backends in `pyproject.toml` | high |
| Download and run | Fetch followed by `exec`, `eval`, `subprocess` or `os.system` on the result; `curl … \| sh` in any file | high |
| Sensitive reads | Paths with `~/.ssh`, `.aws`, `.env`, browser profile dirs, wallet dirs | high |
| Obfuscation | `exec`/`eval`/`compile` on decoded data; `base64`, `zlib`, `marshal` chains; string literals over 1 KB of base64 or hex | medium to high |
| Odd network targets | Hardcoded IPs, Discord or Telegram webhooks, paste sites, URL shorteners | medium |
| Auto-run config | `.vscode/tasks.json` with `runOn: folderOpen`, `.github/workflows` on `pull_request_target`, `.githooks`, Makefile default targets that fetch | medium |
| Hidden text | Bidirectional Unicode controls, zero-width characters, code past column 200 after whitespace | medium |
| Committed binaries | Executables or archives in a source-only repo | low |
| Account signals | Repo or account younger than 30 days, one giant commit | info |

Dependency risk (typosquats, low-download packages) needs PyPI lookups and moves to after M3.

## Evaluation

The malicious side of the corpus comes from DataDog's dataset, and GuardDog is the baseline to beat on detection, since it is the closest open-source rule-based scanner.

- **Known malicious:** [DataDog malicious-software-packages-dataset](https://github.com/DataDog/malicious-software-packages-dataset), 29,847 packages across npm, PyPI, IDE extensions and AI Skills, stored as ZIPs with the password `infected`, Apache-2.0. Start with 100 PyPI samples.
- **Known good:** 30 small, popular Python repos (CLI tools, Flask apps, libraries) that have a real `setup.py` or network code, so the rules get exercised without being guilty.
- **Baseline:** [GuardDog](https://github.com/DataDog/guarddog), DataDog's Apache-2.0 CLI that scans PyPI, npm and other ecosystems with YARA rules and metadata checks.
- **Explanation test:** the M3 viewer exit check, run with 3 to 5 people on repos they have not seen.

The dataset holds packages, not GitHub repos. Ingest therefore needs a second input: a local archive read into memory without extracting to disk. Samples stay encrypted at rest and are only opened inside the analyzer, which never executes them.

Metrics: detection rate on malicious samples, false-positive rate on good repos, findings per repo, and the cases where GuardDog and Understanding disagree.

## Repo layout and first steps

The first working session covers M0 and the start of M1, and ends with `understanding fetch` printing a repo's file list.

```
understanding/
  README.md
  LICENSE
  pyproject.toml
  docs/PLAN.md            this plan, kept in the repo
  src/understanding/
    cli.py                analyze, fetch
    ingest/               github.py, archive.py
    parse/                python_ast.py
    resolve/              calls.py
    detect/               rules/ one file per rule
    schema.py             analysis.json types
  viewer/                 React + Cytoscape.js, built in M3
  tests/
    fixtures/             tiny hand-made repos with known answers
  .github/workflows/ci.yml
```

- [ ] Connect GitHub to Claude and share the repo URL
- [ ] Push the README as the first commit
- [ ] Pick the license
- [ ] Add `pyproject.toml`, the package skeleton, pytest, ruff and CI (M0)
- [ ] Write `schema.py` for the v0 schema above
- [ ] Build `ingest/github.py`: tree and tarball fetch, limits, token support
- [ ] Make 3 fixture repos with hand-written expected graphs, for M2

## Risks and open questions

The biggest risk is that Python's dynamic features make the call graph look more certain than it is; the confidence field and the evidence rule exist to stop that.

- **Dynamic Python.** `getattr`, decorators, monkeypatching and plugin loading hide real calls. Mitigation: mark these as `unknown` edges and show them in the viewer, never drop them.
- **Prompt injection.** Repos can contain comments written to steer an LLM. Mitigation: the LLM never decides findings, repo text goes in as quoted data, and an injection fixture is part of the M5 exit check.
- **Handling malware.** Samples are dangerous on your machine. Mitigation: keep them encrypted, analyze in memory, never `pip install` anything from the corpus, and ideally run evaluation in a container or VM.
- **GitHub rate limits.** 60 requests an hour without a token, 5,000 with one. Mitigation: the tarball fetch keeps it to a few requests per repo.
- **Scope creep.** The README already warns about this. Mitigation: nothing past M4 starts before M2's 95% check passes.

Decided:

- Goal: open source first, possibly a product later. The visual breakdown is the main benefit.
- Python first, with an architecture that lets any language be added.
- Evaluation runs on your machine for static analysis and demos. A VM comes later for dynamic install checks.

Still open:

- Which license? Apache-2.0 suits a project that may become a product.
- The repo URL, and GitHub connected to Claude.
