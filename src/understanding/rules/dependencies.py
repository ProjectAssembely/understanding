"""Dependencies that look like a slip of the keyboard away from a popular package.

Typo-squatters publish ``reqeusts`` or ``colorsama`` and wait for someone to mistype. This
check is offline: it compares each dependency with the most downloaded PyPI and npm
packages bundled in ``understanding/data``. A name that is itself popular is never flagged;
only the top of the list counts as worth imitating.
"""

from __future__ import annotations

from functools import cache
from importlib import resources

from understanding.deps import Dependency, normalize
from understanding.rules.common import Context
from understanding.schema import Severity

L = Severity.LOW
TARGETS = 1500  # how far down the popularity list a squatter's target can be

# letters people (and fonts) confuse
_CONFUSE = str.maketrans({"0": "o", "1": "l", "3": "e", "5": "s", "4": "a", "7": "t"})


@cache
def popular(ecosystem: str) -> tuple[frozenset[str], dict[str, int]]:
    """All the names known to be popular, and the rank of each of the top TARGETS."""
    name = "popular-pypi.txt" if ecosystem == "pypi" else "popular-npm.txt"
    text = resources.files("understanding.data").joinpath(name).read_text(encoding="utf-8")
    names = [normalize(ecosystem, n) for n in text.split() if n]
    return frozenset(names), {n: i for i, n in enumerate(names[:TARGETS])}


def _one_edit(a: str, b: str) -> bool:
    """One insertion, deletion, substitution or swap of two neighbours turns a into b."""
    if a == b or abs(len(a) - len(b)) > 1:
        return False
    if len(a) == len(b):
        diff = [i for i in range(len(a)) if a[i] != b[i]]
        if len(diff) == 1:
            return True
        return (
            len(diff) == 2
            and diff[1] == diff[0] + 1
            and a[diff[0]] == b[diff[1]]
            and a[diff[1]] == b[diff[0]]
        )
    if len(a) > len(b):
        a, b = b, a
    i = 0
    while i < len(a) and a[i] == b[i]:
        i += 1
    return a[i:] == b[i + 1 :]


def _squashed(n: str) -> str:
    return n.replace("-", "").replace("_", "").replace(".", "")


def look_alike(ecosystem: str, name: str) -> str | None:
    """The popular package this name imitates, or None."""
    n = normalize(ecosystem, name)
    known, targets = popular(ecosystem)
    # short names sit one edit away from thousands of honest ones; @types/ is DefinitelyTyped
    if n in known or len(n) < 5 or n.startswith("@types/"):
        return None
    best: tuple[int, str] | None = None
    for t, rank in targets.items():
        if len(t) < 5:
            continue
        same = (
            _one_edit(n, t)
            or n.translate(_CONFUSE) == t
            or (_squashed(n) == _squashed(t) and n != t)
        )
        if same and (best is None or rank < best[0]):
            best = (rank, t)
    return best[1] if best else None


def check(ctx: Context, deps: list[Dependency]) -> None:
    for d in deps:
        target = look_alike(d.ecosystem, d.name)
        if not target:
            continue
        where = "PyPI" if d.ecosystem == "pypi" else "npm"
        # many honest packages sit one letter from a popular one (efinance, yfinance), so
        # this alone is low; `understanding registry` raises it when the package is also new
        # or barely used
        ctx.add(
            "SEC-DEPENDENCY",
            L,
            f"depends on '{d.name}', one slip away from the popular {where} package '{target}' "
            "(a typo-squat, or a typo that installs someone else's code)",
            d.path,
            d.line,
        )
