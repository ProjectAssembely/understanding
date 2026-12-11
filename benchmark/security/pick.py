"""Pick the malicious PyPI samples for the security evaluation, reproducibly.

Reads the list of sample paths in DataDog's malicious-software-packages-dataset
(``git ls-tree -r --name-only HEAD samples/pypi/``), keeps one version per package from
``malicious_intent``, and draws a fixed-seed sample spread over the discovery years in
proportion to the dataset. Prints one path per line.
"""

from __future__ import annotations

import random
import sys
from collections import defaultdict


def main(listing: str, n: int = 100, seed: int = 2026) -> None:
    by_pkg: dict[str, str] = {}
    for line in open(listing, encoding="utf-8"):  # noqa: SIM115
        p = line.strip()
        parts = p.split("/")
        if len(parts) < 5 or parts[2] != "malicious_intent" or not p.endswith(".zip"):
            continue
        by_pkg.setdefault(parts[3], p)  # first version listed for each package
    by_year: dict[str, list[str]] = defaultdict(list)
    for p in sorted(by_pkg.values()):
        by_year[p.rsplit("/", 1)[-1][:4]].append(p)
    rnd = random.Random(seed)
    total = sum(len(v) for v in by_year.values())
    picked: list[str] = []
    for year in sorted(by_year):
        k = round(n * len(by_year[year]) / total)
        picked += rnd.sample(by_year[year], min(k, len(by_year[year])))
    for p in sorted(picked[:n]):
        print(p)


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 100)
