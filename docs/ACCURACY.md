# Accuracy log

Each entry records a hand audit of the Python adapter's output on a real repo. Results are
from random samples, so they are estimates, not proofs.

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
