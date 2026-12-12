# Why the analysis can't be 100% accurate, and what is left

Understanding reads a repo's code without running it. This page explains, in plain
language, why no tool that works this way can be right about every call and every piece
of malware. It also lists the gaps we measured on code we had never seen, and what each
gap would need. The numbers come from `benchmark/fresh/` (see `docs/ACCURACY.md` and
`docs/SECURITY_EVAL.md`).

## The short proof

Take any question about what a program *does* when it runs: "which function does this
line call?", "does this package ever send my files anywhere?". In 1953 Henry Rice proved
that no program can answer a question like that correctly for every program
(**Rice's theorem**). It follows from Turing's halting problem, and the trick fits in four
lines:

```python
def mystery():
    if some_program_finishes():  # any program at all
        handler = save_file
    else:
        handler = send_to_server
    handler()
```

A tool that always knew which function `handler()` calls would also know whether
`some_program_finishes()` returns, for every possible program. Turing proved in 1936 that
nothing can know that. So a perfect call map is impossible, and so is a perfect malware
detector: swap `send_to_server` in for the bad behaviour and the same argument applies.

This isn't only a theoretical worry. Python decides a lot while it runs: which class an
import gives you, which object a parameter holds, which function a dictionary entry or
`getattr(obj, name)` points to, and whether `eval` runs text that arrived over the network.

## What we do instead

1. **Never guess.** When the code doesn't settle the answer, the call stays *unnamed*
   and is listed as such, rather than drawn as a road to the wrong place. A wrong road is
   worse than a missing one, because you would trust it.
2. **Say how sure we are.** Calls that depend on a fallback import or on which subclass
   is running are marked *likely*, not *exact*.
3. **Watch it run.** `understanding record` records real calls from an actual run (in a
   sandbox for untrusted code). For the paths that run, that closes the gap completely.
   Paths that didn't run stay unknown, which is the same limit in a different form.
4. **Look outside the code.** Some malware has no code at all. `understanding registry`
   checks package names, versions and dependencies instead.

## What we measured on unseen code

The fresh benchmark was made after the analyzer was finished. Its four repos and 120
packages had never been looked at. Two repos were kept as a *test* split: their
mistakes were only read after the fixes were done, so the numbers below are honest. The
samples are small, so each number comes with a 95% range.

| | Result | 95% range |
| --- | --- | --- |
| Calls named correctly, when a name was given (test split) | 29 of 31 (93.5%) | 79% to 98% |
| Calls that could be named and were (test split) | 29 of 35 (82.9%) | 67% to 92% |
| Same two numbers, dev split, after fixes | 36 of 36 (100%) and 36 of 37 (97.3%) | 90% to 100%, 86% to 99% |
| Malicious packages flagged (60 new samples) | 55 of 60 (91.7%) | 82% to 96% |
| Popular repos flagged (60 new repos) | 5 of 60 (8.3%), of which 2 are plain false alarms | 4% to 18% |
| Second fresh set (sqlparse, cattrs, attrs), before the 2026-12-12 fixes: named correctly / could be named and were | 41 of 41 (100%) and 41 of 48 (85.4%) | 91% to 100%, 73% to 93% |
| Same set, after the fixes (read once) | 42 of 42 (100%) and 42 of 48 (87.5%) | 92% to 100%, 75% to 94% |
| Third fresh set (jsonschema, lark, arrow), after the later 2026-12-12 fixes (totals only) | 48 of 50 (96.0%) and 48 of 54 (88.9%) | 87% to 99%, 78% to 95% |

The six calls the second set still misses are all ones a reader can name but this analyzer
can't yet: an `argparse` argument group's `add_argument`, a mixin calling a method only its
partner class has, a method on `isinstance(x, (A, B))` that A and B share, `.append` on a
list of tuples indexed twice, `.get` on a class's `__dict__`, and a variable whose type is
fixed by an `isinstance` test above it. None of them names a wrong target; they are left
unnamed. Four of those six are fixed now (see `ACCURACY.md`); the third fresh set measures
the result on code that was never read.

## The gaps, with real examples

### Calls that truly can't be known before running (2 of the 4 test-split errors)

- **tqdm picks its class when it starts.** `tqdm/auto.py` uses the notebook progress bar
  if Jupyter is installed and the terminal one if not. So `super().clear()` in
  `tqdm/contrib/telegram.py` calls `tqdm_notebook.clear` on one machine and
  `tqdm.clear` on another. We named the notebook one, which is wrong half the time. It
  should have stayed unnamed.
- **Three possible imports.** `tqdm/notebook.py` tries
  `IPython.html.widgets.FloatProgress`, then `ipywidgets.FloatProgress`, then
  `FloatProgressWidget`, and keeps whichever works. `IProgress(...)` was named after one of
  them. The honest answer is "one of three, depending on what is installed".

Both are now known cases. The fix is to treat a class or name bound in more than one way
by imports as unknown rather than picking one. It will be measured on a new fresh split,
not on this one.

### Calls a reader can name, that we don't yet (the 4 test-split misses)

These are not impossible. They are the next fixes, each cheap:

- An object called like a function runs its class's `__call__`:
  `self.validate_length(value)` in marshmallow is a `Length` validator.
- `except ValidationError as err:` means `err` is a `ValidationError`, so
  `err.normalized_messages()` is known.
- Chains through standard-library results:
  `ret.astimezone(tz).replace(...)` on a `datetime`.
- A class attribute holding a built-in type: `dict_class = dict`, then
  `self.dict_class()`.

The dev split's only remaining miss is a value set by `x if cond else y`, where the two
branches are a call through a configurable "highlighter" and a `Text(...)`. Naming it would
mean following what a user-supplied callable returns, which is the same limit as above.

### Malware a code reader can't see (the 5 misses)

- **No code at all** (2): `mlc-llm-nightly` 99.99.100 is only metadata, a classic
  "dependency confusion" placeholder. `noed-hill` is an empty package whose keywords
  literally say "typosquatting". Code analysis has nothing to read. Name, version and
  registry checks (`understanding registry`) are the right tool here.
- **The payload is a dependency** (1): `pycrypting` depends on `request`, a known fake of
  `requests`. The harm happens in a package that isn't in the archive.
- **The payload is in a data file** (1): `test23414234234` ships a 194 KB file called
  `build.pypi` and an empty `__init__.py`. Nothing in the archive runs that file, so
  whatever uses it lives elsewhere.
- **A near-perfect copy** (1): `tlask` is a copy of Flask under a misspelled name. Its
  code reads like Flask because it mostly *is* Flask. Telling a faithful copy with one
  small change from the real thing needs a comparison against the real package, not rules.

### Honest code that looks like an attack (the 5 flagged repos)

- **Real behaviour, harmless intent** (3): Skyvern downloads a browser and starts it, mypy's
  `setup.py` replaces a build step to compile itself, and akshare fetches data from a
  government server by bare IP address and ships an obfuscated JavaScript file it got from
  that site. Each does exactly what the rule looks for. Whether it is acceptable depends on
  *why*, and intent is not in the code.
- **Attack text kept as data** (2): deepeval's red-team templates and a review script in
  openworker store reverse-shell and encoded PowerShell strings as examples. The text is
  identical to a real attack. Only the fact that nothing ever runs it makes it harmless, and
  "nothing ever runs this" is again a question about run time.

This is the same wall from the other side. Code that downloads and runs a program, or
writes a shell command into a string, is sometimes an attack and sometimes a feature.

## Size limits: part of a big repo is never read

Everything above is about the files that were read. A big repo can be cut short before
the analysis starts, because ingest keeps at most:

| Limit | Default | What happens past it |
|---|---|---|
| Text files | **200** | every further text file is left out |
| One file | 1 MB | that file is left out (and flagged, since hidden payloads are often huge) |
| All files | 50 MB | reading stops there |

**What gets cut.** The 200 counts every text file (source, docs, config, JSON), not only
code. Binaries are listed and don't count. A local folder is walked in sorted path order;
a GitHub download, in the order of the archive. So the first 200 text files by path are
kept and the rest (often a whole package, or most of `src/`) are not on the map at all. A
call into a file that was cut looks like a call that could not be named, and a finding in
it is never seen. This is what cut axios short.

**How to tell.** `understanding analyze` prints `N files skipped or unparsed`, and each cut
file is listed in the analysis under `errors` as `path: file limit of 200 reached`. On the
map, the right panel shows "N files skipped" just above the colour key; open it to see
which.

**Can it be raised?** Not from the command line yet: the limits are the defaults of
`Limits` in `src/understanding/ingest/limits.py`, and changing `max_files` there raises
it. The cost grows with the files read (parse time and the size of the page), so a higher
default needs a timing check first.

## So how close can it get?

For call names, the realistic ceiling is "every call the source settles", which is
roughly the 97% the dev split now reaches. The rest depends on run time and should stay
unnamed or be recorded by watching a run. For malware, rules on code can't see payloads
that aren't in the code. Name and dependency checks, comparison against known-good
packages, and sandboxed runs each cover part of what remains. No combination reaches 100%,
because of the proof above.
