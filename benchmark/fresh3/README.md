# Third fresh held-out benchmark

Made on 2026-12-12, after the second fresh set's mistakes were read (`../fresh2/`).

Three repos drawn with `random.Random(2029).sample(pool, 3)` from ten popular pure-Python
libraries that appear in no earlier list (the old 6-repo benchmark, `../fresh/`,
`../fresh2/` and every list in `../security/`): tomlkit, python-dateutil, arrow, pluggy,
more-itertools, boltons, mistune, jsonschema, tabulate, lark. Drawn: **jsonschema, lark,
arrow**. Each is pinned to a commit (`repos.json`), with 20 call sites drawn at random from
the package folder (seed = the commit; tests inside the package folder count too) and
labelled by hand **blind** (`--draft 20 --blind`).

One leak to note: drafting also printed per-repo counts of how many blank labels the
analyzer answered, though not its answers. Labels were written from the source alone.

All three are the **test** split: only totals are read. `run.py --suite fresh3` hides the
mistakes unless `--show-test`, which is kept for the final report.

Labelling rules are the same as `../fresh/README.md` and `../fresh2/README.md`. Calls on a
value whose declared type is a base class are labelled with the base class's method
(`locale.describe` where `locale` is annotated `Locale` is `arrow.locales:Locale.describe`),
methods a `unittest.TestCase` subclass inherits are `ext:unittest.TestCase.<name>`, and a
variable narrowed by `isinstance` has the narrowed type.

```
python benchmark/run.py --suite fresh3
```

Baseline before any fix (2026-12-12): precision 95.9%, recall 87.0% (47 of 54 knowable
call sites right, 2 wrong).
