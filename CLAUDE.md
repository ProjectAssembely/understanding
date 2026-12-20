# CLAUDE.md

A short map of this repo for new sessions, so you don't have to read everything first. The
README says what the product is; docs/GUIDE.md covers every feature in detail.

**Keep this file true.** Any PR that changes the layout (files or folders added, moved or
removed), a command (build, test, lint, CLI), the schema or a convention below must update
CLAUDE.md in the same PR. If you notice this file is wrong, fix it in the PR you are working on.

## What it is

Understanding reads a repo (Python, JavaScript/TypeScript, Go, Rust, Java) without running it,
writes one `analysis.json`, and draws it as a 3D city: modules are cities, functions are
buildings, calls are roads. Security findings are painted red, likely bugs orange. Optional AI
explanations (Claude, Claude Code or a local Ollama model) are layered on top of the facts.

## Layout

```
src/understanding/        the Python package (CLI, analyzer, explanation helper)
  cli.py                  `understanding` entry point; subcommands: fetch, analyze, explain,
                          serve, impact, registry, osv-sync, record, view
  ingest/                 read a repo into memory (GitHub tarball or local dir); size limits
                          (200 text files, 1 MB/file, 50 MB total) in limits.py
  adapters/               one adapter per language -> shared schema (base.py is the contract)
    python.py             stdlib ast; python_effects.py maps outside APIs to effects
    javascript.py         tree-sitter JS/TS/TSX; javascript_effects.py
    go.py rust.py java.py on top of _treesitter.py (shared graph building)
  analyze.py              runs every adapter over a snapshot -> one Analysis
  schema.py               the Analysis dataclasses (SCHEMA_VERSION "0"); mirrored by
                          viewer/src/types.ts, so change both together
  rules/                  detect stage: security.py (Python, red), javascript.py (JS/npm),
                          bugs.py (orange), dependencies.py (offline typo-squats), common.py
  about.py                repo purpose from manifest + README (the map's first look)
  impact.py               change impact from a diff / git range / PR
  deps.py registry.py osv.py   dependency manifests; online PyPI/npm/OSV checks (opt-in)
  explain.py              AI explanations: providers, prompts, per-level TASK_GUIDE, cache
  guard.py                masks secrets, shows hidden Unicode, defangs prompt tags before
                          anything is sent to a model
  budget.py               per-session and per-day request/token caps
  serve.py                127.0.0.1 helper: start screen, live explanations, sky-monitor runs
  recorder.py watch.py live_run.py   watch-a-call: record a run, sandbox (podman/docker),
                          live runs for the sky monitor (incl. BrowserRun for the browser sandbox)
  js_instrument.py js_recorder/      the same for JS/TS (Node hooks)
  report.py               writes the single-file HTML map from viewer_dist/index.html
  viewer_dist/            BUILT viewer (index.html, node-worker.js). Generated, but committed
  data/                   popular PyPI/npm names for the typo-squat check
viewer/                   React + three.js + Vite viewer (TypeScript)
  src/App.tsx             top-level state and panels
  src/CityScene.tsx       the three.js scene; src/city.ts is pure layout/road routing (tested)
  src/model.ts            pure graph logic (zoom levels, lifted edges)
  src/Details.tsx         right-hand details panel; Breakdown.tsx = Explain overlay
  src/tour.ts Tour.tsx    guided tour; overview.ts first look; theme.ts all scene colours
  src/looks.ts            the looks (Original, Quiet editorial) from the View menu (ViewMenu.tsx):
                          scene colours over theme.ts; editorial.css styles the page for a look
  src/lesson.ts Lesson.tsx  full-screen lesson: the tour drawn stroke by stroke on a dark board
  src/sandbox.worker.ts   Python in the browser sandbox (Pyodide); src/node/ = JS sandbox worker
  src/front-end/          decorative only: sky, ambient sound, radio
  *.test.ts               vitest, next to the code they test
tests/                    pytest; tests/fixtures/ are small sample repos (never run)
benchmark/                accuracy benchmarks (run.py) and security evals (security/)
docs/                     GUIDE.md, ACCURACY.md, SECURITY_EVAL.md, LIMITS.md, PLAN.md, img/
```

Pipeline: ingest -> parse (adapter) -> resolve (calls/imports, each with a confidence) ->
detect (effects, rules) -> emit `analysis.json`. The viewer and explain layer only read that file.
Language-specific syntax never leaves the adapters.

## Commands

```sh
pip install -e ".[dev]"            # add ",ai" for the anthropic SDK
pytest && ruff check . && ruff format --check .

cd viewer && npm ci
npm test                           # vitest
npm run build                      # tsc + both vite builds -> src/understanding/viewer_dist/
npm run dev                        # live viewer; drop an analysis.json on the page

python benchmark/run.py [--suite js|go|rust|java|fresh|fresh2|fresh3]
```

CI (.github/workflows/ci.yml) runs ruff, ruff format, pytest on Python 3.12 and 3.13, then
tsc, vitest and both vite builds, and fails if `viewer_dist` differs from what is committed.
**After any viewer change, run `npm run build` and commit `src/understanding/viewer_dist/`.**

## Conventions

- Python 3.12+, ruff (line length 100, rules E F I B UP S). Module docstrings explain *why*
  in plain prose; keep that style.
- Nothing from an analyzed repo is imported, installed or run, except by an explicit run
  (`record`, the sky monitor), and then only in a sandbox.
- When a call target can't be proved, leave it unnamed rather than guess.
- New language = one adapter class meeting `adapters/base.py`, plus a benchmark suite.
- Viewer: red and orange are reserved for findings. Colours come from theme.ts (a look's
  overrides from looks.ts). Muted, not neon. The Original look is the default; a look's page
  styles key on `<html data-look>` and must leave the Original untouched. Pure logic goes in plain .ts files with tests; three.js stays in CityScene.tsx.
- Bundle only fonts and assets whose licence allows redistribution (credits in
  viewer/src/front-end/assets/CREDITS.md).

## Standing rules from the project owner

- One PR and one squash-merge per separate change, so each can be reverted alone. Branch per
  change; merge once CI is green.
- Clear, coherent explanations come first. After that, minimize every cost to the user: AI
  tokens (cheapest model that keeps quality, caching, no-AI answers where possible), paid
  services and setup. Never save cost in a way that makes the map or explanations worse.
- Accuracy is measured honestly: never tune on held-out data. `benchmark/fresh3` is the
  current Python test split (totals only; don't read its individual misses). Once a split's
  misses are read it becomes dev, and a new held-out set is made before the next fix. Label
  with `--blind`. The history is in docs/ACCURACY.md.
- Never run untrusted code in the cloud session. Never commit API keys.
- The README and opening screen lead with learning a codebase; vetting it comes second.
