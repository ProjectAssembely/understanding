# Second fresh held-out benchmark

Made on 2026-12-12, after the first fresh set's test split (marshmallow, tqdm) was spent.

Three repos drawn with `random.Random(2028).sample(pool, 3)` from ten popular pure-Python
libraries that appear in no earlier list (the old 6-repo benchmark, `../fresh/`, and every
list in `../security/`): sqlparse, cattrs, attrs. Each is pinned to a commit
(`repos.json`), with 20 call sites drawn at random from the package code (seed = the
commit) and labelled by hand **blind** (`--draft 20 --blind`), before any analyzer change
made after the draw.

All three are the **test** split: only totals are read. `run.py --suite fresh2` hides the
mistakes unless `--show-test`, which is kept for the final report.

Labelling rules are the same as `../fresh/README.md`. Two examples from this set: a call to
a parameter named `type` (cattrs `enum_structure_factory`) is `unknown`, because it calls
whatever class is passed in; `converter._get_global_name` in attrs is
`attr._make:Converter._get_global_name`, because both branches above it make `converter`
a `Converter`.

```
python benchmark/run.py --suite fresh2
```

Baseline before any fix (2026-12-12): precision 100.0%, recall 85.4% (41 of 48 knowable
call sites right, 0 wrong).
