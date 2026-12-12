# Accuracy log

Each entry records a hand audit of the Python adapter's output on a real repo. Results are
from random samples, so they are estimates, not proofs.

## 2026-12-12 (later): third fresh held-out set, and the second set's gaps

The second set's mistakes had been read, so a third held-out set was made before any change:
`benchmark/fresh3` (jsonschema, lark, arrow; drawn with a new seed from ten popular
libraries in no earlier list; 60 call sites labelled blind). Only its totals are read.

Fixed, using only the second set's known misses (now dev):

- `isinstance(x, C)` gives `x` the type `C` inside the branch, and after a guard such as
  `if not isinstance(x, C): return` for the rest of the block (PR 123).
- `argparse` groups and subcommand parsers are typed (PR 124).
- `__dict__`, `__name__`, `__bases__` and the like are built-in values (PR 125).
- A mixin's `self.meth()` that only its partner class defines is that method, when every class
  using the mixin agrees; `isinstance(x, (A, B))` on the repo's own classes gives their nearest
  shared base (PR 126).

One six-repo label (httpie `target_dict.add` inside `isinstance(target_dict, BaseMultiDict)`)
was `unknown` and is now `ext:multidict.MultiDict.add` under the narrowing rule.

| Set | Before | After |
| --- | --- | --- |
| **fresh3 (held out, totals only)** | 95.9% / 87.0% (47 of 54) | **96.0% / 88.9%** (48 of 54) |
| fresh2 (dev now) | 100% / 87.5% | 100% / 95.8% (46 of 48) |
| fresh (dev) | 100% / 98.6% | 100% / 98.6% |
| six-repo benchmark | 100% / 95.5% | 100% / 96.8% |

The held-out gain is one call: the new repos mostly use other patterns. fresh3 also has the
first wrong answers in a while (2 of 50 named calls); they are not read yet, so the set
stays usable for the next round of fixes. Still missed on the second set: `.append` on a
list of tuples indexed twice, and a method on a name assigned a `Converter` in one branch
and an attribute checked by `isinstance` in the other. Analysis time on lark: 2.49 s before,
2.62 s after.

## 2026-12-12: second fresh held-out set, and the last known gaps

The first fresh set's test split was read for the previous report, so it became dev, and a
new held-out set was made first: `benchmark/fresh2` (sqlparse, cattrs, attrs; 60 call sites
labelled blind before any change). Its baseline was 100% precision, 85.4% recall.

Fixed, using only dev mistakes (`benchmark/fresh`, all four repos now dev):

- A name bound two ways (a `try/except ImportError` fallback, or a run-time choice such as
  `tqdm.autonotebook`) is unknown unless every way names the same thing. This also covers
  names re-exported from such a module, and classes whose base is such a name: a method is
  named only when every class the base could be agrees on it.
- A base class that can't be named stops the method search, because it may define the
  method first.
- `except Error as err` gives `err` the type `Error` in the handler.
- `datetime` methods return `datetime` values (`ret.astimezone(tz).replace()`), and
  lowercase standard classes (`datetime.date`, `collections.deque`) count as types.
- A method returning a type variable (`-> _D`), called through a subclass of `Base[X]`
  (also via `super()`), returns `X`.
- `self.check(v)`, where `self.check` holds an instance, is that class's `__call__`.
- A class attribute holding a built-in type (`dict_class = dict`) makes a built-in value.

Two old labels followed the previous "last import wins" rule and were changed to unknown:
`httpx/_decoders.py:155` (brotli or brotlicffi) and the `simplejson`/`json` fixture in
`tests/fixtures/reexports`.

| Set | Before | After |
| --- | --- | --- |
| fresh (dev now) | 97.0% / 92.9% | 100% / 98.6% |
| six-repo benchmark | 100% / 95.6% | 100% / 95.5% (one label changed to unknown) |
| **fresh2 (held out, read once)** | 100% / 85.4% | **100% / 87.5%** (42 of 48) |

The held-out gain is small: the dev fixes were for patterns that the new repos mostly don't
use. The six held-out misses are other kinds: an `argparse` argument group's methods, a
mixin calling a method that only its partner class has, `isinstance` with a tuple of
classes, a list of tuples indexed twice, `type.__dict__`, and a variable whose type is fixed
by an `isinstance` test just above. Analysis time on psf/black: 4.30 s before, 4.45 s
after (median of 3), within run-to-run noise.

## 2026-12-11: fresh held-out benchmark, and cheaper wins

`benchmark/fresh/` holds four repos never used for tuning (rich and jinja as the **dev**
split, marshmallow and tqdm as the **test** split), 20 call sites each, labelled by hand
without seeing the analyzer's answer. Only the dev split's mistakes were read.

| Split | Run | Labelled: right | wrong | missed | right "unknown" | Precision | Recall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| dev (40) | before | 32 | 0 | 5 | 3 | 100% | 86.5% |
| dev (40) | after | 36 | 0 | 1 | 3 | 100% | 97.3% |
| test (40) | before | 29 | 2 | 4 | 5 | 93.5% | 82.9% |
| test (40) | after | 29 | 2 | 4 | 5 | 93.5% | 82.9% |

The test split didn't move: none of the fixes happened to touch its 40 sites, which is
what an honest held-out number looks like. The older six-repo benchmark stays at 100%
precision and 95.6% recall. Across the four fresh repos, named calls went from 4,997 to
5,429 and calls on built-in values from 680 to 860; unnamed calls fell from 1,748 to 1,136
(35% fewer). A hand audit of 50 newly named calls in rich, jinja and black found no errors.

What was added: a local name that holds a method (`append = text.append; append(x)`);
`cls(...)` in a classmethod makes an instance of the class; module code under
`if __name__ == "__main__":` and other top-level blocks is typed; `str.join`,
`Exception.__init__` and the like are built-in; `object`'s own methods (`self.__new__`) are
built-in when every base class is in the repo; results of `re.match`/`search`, `Match.group`,
`re.sub`/`split`, `base64`, `os.urandom`, `os.getenv` and `json.dumps` are typed.

Cost on a new repo: none measurable. Median of three analyses, run alternately with the
previous version on the same machine: rich 5.1 s, jinja 2.2 s, marshmallow 1.8 s, tqdm
1.0 s, black 7.5-8.6 s, within the run-to-run noise of the previous version.

## 2026-12-11: JavaScript and TypeScript adapter

The new adapter reads `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts` and `.tsx` with
tree-sitter and writes the same graph as the Python adapter, so the map, the rules and the
explanations work unchanged. It follows ES imports and re-exports, `require` (with
destructuring), `module.exports` and `exports.x`, tsconfig path aliases, `index` files as
packages, object namespaces (`res.send = function`), prototypes and classes with `extends`,
`this` and `super` methods, TypeScript annotations, `new` instances and simple aliases.
Express, Fastify and similar route handlers, CLI entry points and `package.json` `bin`
scripts are marked as entry points.

Benchmark: `python benchmark/run.py --suite js` on three repos pinned to commits (express,
CommonJS; axios, ES modules with classes; ky, TypeScript) with 90 call sites drawn at random
from their library code and checked by hand.

| Repo | Call sites | Named | Built-in, left out | Unnamed | Labelled: right | wrong | missed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| express | 407 | 168 | 89 | 150 | 15 | 0 | 2 |
| axios | 2,185 | 776 | 546 | 863 | 21 | 0 | 3 |
| ky | 763 | 354 | 295 | 114 | 27 | 0 | 1 |

Precision 100%, recall 91.3% on the labelled sites. A separate audit of 42 random named calls
found one error (`this.app.enabled` named as a method of an outside class), now fixed.

Known limits: string methods on values whose type comes from a parameter or a narrowing
(`header.trim()` after a check), methods on the result of a static call
(`AxiosHeaders.from(x).normalize()`), and anything built at run time (computed property
names, mixins assembled in loops). These stay unnamed rather than guessed.

## 2026-12-11: type tracking, measured on a six-repo benchmark

`benchmark/` now holds a repeatable benchmark: six repos pinned to commits (requests, flask,
click, httpx, starlette, httpie: a library, two web frameworks, a CLI toolkit, an async client
and a CLI app) and 180 call sites drawn at random from their package code, 30 per repo, each
checked by hand against the source. Run `python benchmark/run.py`; it clones the repos into
a cache folder and only reads them.

A label is the callee a reader of the code can name: a node id, `builtin` for a method of a
built-in value (`"a,b".split`, `items.append`), or `unknown` when it can't be told without
running the code or reading an outside library's source.

The adapter now tracks types: return annotations, annotated parameters and attributes,
`self.x = ...`, class attributes that hold a class (`response_class = Response`), module
variables (also when imported), list element types in `for` loops, tuple unpacking, and a
small table of standard-library results (`re.compile`, `logging.getLogger`, `gettext`,
`os.path`). A name assigned on only some paths, or to different types, becomes unknown.
Methods of built-in values are left out like `print()`.

| Run | Call sites | Named | Built-in, left out | Unnamed | Labelled: right | wrong | missed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| before | 7,679 | 4,478 | 0 | 3,201 | 112 | 3 | 46 |
| after | 7,679 | 4,796 | 1,121 | 1,762 | 151 | 0 | 7 |

On the labelled sites, precision went from 97.4% to 100% and recall from 70.9% to 95.6%.
Unnamed calls fell by 45%. A separate audit of 40 newly named calls and 30 newly built-in
calls found one error (a parameter reassigned in an `if` took the reassigned type), which led
to the path rule above.

Known limits: names re-exported from a compat module that shadow builtins
(`from .compat import str`), `isinstance` narrowing, tuple results of function calls, values
from outside libraries' functions, and dynamic attributes on `threading.local`.

## 2026-12-10: psf/requests and pallets/itsdangerous

Method: clone the repo, run `understanding analyze --local <repo>/src`, draw a seeded random
sample of call edges and check each one against the source by hand. A sample of unresolved
calls was also checked to find calls the adapter could have named but didn't.

| Repo | Run | Edges sampled | Wrong | Resolvable calls missed (of 40 unresolved sampled) |
| --- | --- | --- | --- | --- |
| psf/requests | before fixes | 40 | 0 | 9 |
| psf/requests | after fixes | 40 (fresh sample) | 2 | 1 |
| psf/requests | after second fixes | - | 0 of the 2 remain | - |
| pallets/itsdangerous | after all fixes | 30 | 0 | not sampled |

Errors found and fixed (each now has a labeled case in `tests/fixtures/reexports`):

- Names re-exported from an internal compat module (`from .compat import urlparse`) were left
  unresolved instead of pointing at `urllib.parse.urlparse`.
- `super().meth()`, generic bases (`MutableMapping[str, T]`), methods inherited from an external
  base class and top-level aliases (`clock = time.perf_counter`) were not followed.
- A name defined in a `try/except ImportError` fallback, or imported two different ways, was
  marked exact. It is now likely.
- `self.__dict__.copy()` was attributed to the external base class.
- A parameter annotated `Any` was treated as a type, giving `typing.Any.encode`.
- `__version__.split()` on an imported value produced a fake external API.

Known limits, reported as unresolved by design: methods on values of unknown type (most
`str`/`dict`/`list` methods), calls on the return value of a function, names rebound inside
`if` blocks, and builtins re-exported through a compat module (`from .compat import str`).
