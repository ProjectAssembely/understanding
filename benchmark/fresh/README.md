# Fresh held-out benchmark

Made on 2026-12-11 to measure accuracy on code the analyzer was never tuned on. None of
these repos or samples were looked at while writing or fixing the analyzer before then.

**Spent 2026-12-12:** the test split's mistakes were read for the final report of PRs 76-78,
so marshmallow and tqdm are now **dev** too. The held-out call-resolution set is now
`../fresh2/`.

## Call resolution

Four repos pinned to commits (`repos.json`), 20 call sites each drawn at random from the
package code with a fixed seed, labelled by hand **blind** (drafted with `--blind`, so the
analyzer's answer was not shown while labelling).

- **dev** split (rich, jinja): mistakes here may be read and used to improve the analyzer.
- **test** split (marshmallow, tqdm): only the totals are read. `run.py` hides the test
  split's mistakes unless `--show-test` is passed, which is kept for the final report.

```
python benchmark/run.py --suite fresh
```

A label is the callee a reader of the code can name from the source alone: a node id,
`builtin` for a method of a built-in value, or `unknown` when it depends on what is passed
in or on the environment at run time (`tqdm.auto` picks a notebook or terminal class
depending on where it runs, a parameter with no annotation, a value set to one of two
functions).

## Security findings

- `../security/fresh-samples.txt`: 60 malicious PyPI packages from DataDog's dataset,
  drawn with seed 2027 in proportion to discovery year, excluding every package in the
  tuning and held-out sets.
- `../security/fresh-clean-python-repos.txt`: 60 popular Python repos (GitHub search
  results 301-500 by stars, minus the 300 already used), drawn with seed 2027.

Both are run once and reported; rules are not changed because of them.
