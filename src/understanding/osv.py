"""Known vulnerabilities and malware in a repo's dependencies, from the OSV database (osv.dev).

Two ways to reach the same data, both free and needing no account:

- **live**: one batched request to api.osv.dev for all the packages at once, then each
  advisory's details, read once and kept. Answers are kept for a day, so looking at the same
  repo again costs nothing.
- **offline copy**: ``understanding osv-sync`` downloads OSV's own published export (one zip
  per ecosystem, from osv-vulnerabilities.storage.googleapis.com) and keeps a compact index on
  this machine. Later syncs fetch only the advisories changed since. When api.osv.dev can't be
  reached, the copy answers instead, so a blocked network or no network still gets a result.

Only package names and versions are sent. Nothing is installed or run.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from understanding.budget import state_file
from understanding.deps import normalize

API = "https://api.osv.dev/v1/querybatch"
EXPORT = "https://osv-vulnerabilities.storage.googleapis.com"
ECOSYSTEMS = {"pypi": "PyPI", "npm": "npm"}
ANSWER_DAYS = 1  # how long a live answer is trusted before asking again
BATCH = 500  # packages per request (the API takes up to 1000)

Fetch = Callable[[str, bytes | None], bytes | None]  # url, POST body -> raw bytes (None for 404)


def http_get(url: str, body: bytes | None = None) -> bytes | None:
    if not url.startswith((API, EXPORT)):
        raise ValueError(f"refusing to fetch {url}")
    headers = {"User-Agent": "understanding"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers)  # noqa: S310
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310
            return resp.read()
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def home() -> Path:
    return state_file().parent / "osv"


# ---- versions

_PEP440 = re.compile(
    r"^v?(?:(\d+)!)?(\d+(?:\.\d+)*)"
    r"(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d*))?"
    r"(?:(?:-(\d+))|(?:[-_.]?(post|rev|r)[-_.]?(\d*)))?"
    r"(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+.*)?$",
    re.IGNORECASE,
)
_PRE = {"a": 0, "alpha": 0, "b": 1, "beta": 1, "c": 2, "rc": 2, "pre": 2, "preview": 2}
_LOW, _HIGH = -(10**18), 10**18


def _pypi_key(v: str) -> tuple | None:
    m = _PEP440.match(v.strip())
    if not m:
        return None
    epoch, rel, pre, pre_n, post_alt, post, post_n, dev, dev_n = m.groups()
    release = [int(x) for x in rel.split(".")]
    while len(release) > 1 and release[-1] == 0:
        release.pop()
    if pre:
        pre_k: tuple = (_PRE[pre.lower()], int(pre_n or 0))
    elif dev and not (post or post_alt):
        pre_k = (_LOW,)  # 1.0.dev1 comes before 1.0a1
    else:
        pre_k = (_HIGH,)
    post_k = int(post_alt) if post_alt else (int(post_n or 0) if post else _LOW)
    dev_k = int(dev_n or 0) if dev else _HIGH
    return (int(epoch or 0), tuple(release), pre_k, post_k, dev_k)


def _npm_key(v: str) -> tuple | None:
    m = re.match(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$", v.strip())
    if not m:
        return None
    pre = m.group(4)
    if pre is None:
        pre_k: tuple = ((1,),)  # a release sorts after any of its pre-releases
    else:
        pre_k = (
            (0,),
            tuple((0, int(p), "") if p.isdigit() else (1, 0, p) for p in pre.split(".")),
        )
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), pre_k)


def version_key(ecosystem: str, v: str) -> tuple | None:
    """A sortable key for a version, or None if it can't be read."""
    if v == "0":
        return (_LOW,)
    return _pypi_key(v) if ecosystem == "pypi" else _npm_key(v)


def affects(entry: dict, ecosystem: str, version: str) -> bool:
    """Does one compact advisory entry (its ``ranges`` and ``versions``) cover this version?"""
    if version in entry.get("versions", ()):
        return True
    me = version_key(ecosystem, version)
    if me is None:
        return False
    for events in entry.get("ranges", ()):
        keyed = []
        for ev in events:
            kind, at = next(iter(ev.items()))
            k = version_key(ecosystem, at)
            if k is not None:
                keyed.append((k, kind))
        keyed.sort(key=lambda e: (e[0], e[1] != "introduced"))
        hit = False
        for k, kind in keyed:
            if kind == "introduced" and me >= k:
                hit = True
            elif kind == "fixed" and me >= k:
                hit = False
            elif kind == "last_affected" and me > k:
                hit = False
            elif kind == "limit" and me >= k:
                hit = False
        if hit:
            return True
    return False


# ---- advisories

_SEVERITY = {"CRITICAL": "critical", "HIGH": "high", "MODERATE": "medium", "MEDIUM": "medium"}


def compact(adv: dict, ecosystem: str) -> dict[str, dict]:
    """One OSV advisory, cut down to what the check needs, per package name it affects."""
    eco = ECOSYSTEMS[ecosystem]
    aliases = [a for a in adv.get("aliases") or [] if isinstance(a, str)]
    sev = str((adv.get("database_specific") or {}).get("severity") or "").upper()
    base = {
        "id": adv.get("id", ""),
        "aliases": aliases,
        "summary": str(adv.get("summary") or adv.get("details") or "")[:200].split("\n")[0],
        "severity": _SEVERITY.get(sev, "low" if sev == "LOW" else ""),
        "modified": adv.get("modified", ""),
    }
    if adv.get("withdrawn"):
        base["withdrawn"] = True
    out: dict[str, dict] = {}
    for aff in adv.get("affected") or []:
        pkg = aff.get("package") or {}
        if pkg.get("ecosystem") != eco or not isinstance(pkg.get("name"), str):
            continue
        name = normalize(ecosystem, pkg["name"])
        e = out.setdefault(name, {**base, "ranges": [], "versions": [], "fixed": []})
        for r in aff.get("ranges") or []:
            if r.get("type") in ("ECOSYSTEM", "SEMVER") and r.get("events"):
                e["ranges"].append(r["events"])
                e["fixed"] += [ev["fixed"] for ev in r["events"] if "fixed" in ev]
        if not e["ranges"]:  # only an explicit list: keep it
            e["versions"] += [v for v in aff.get("versions") or [] if isinstance(v, str)]
    return out


def first_safe(ecosystem: str, version: str, entries: list[dict]) -> str:
    """The lowest fixed release above ``version`` that none of these advisories affect, or ""."""
    me = version_key(ecosystem, version)
    fixes = {v for e in entries for v in e.get("fixed") or []}
    keyed = sorted(
        (k, v)
        for v in fixes
        if (k := version_key(ecosystem, v)) is not None and (me is None or k > me)
    )
    for _, v in keyed:
        if not any(affects(e, ecosystem, v) for e in entries):
            return v
    return ""


def is_malware(entry: dict) -> bool:
    return entry.get("id", "").startswith("MAL-")


def _merge(entries: Iterable[dict]) -> list[dict]:
    """One per vulnerability: PYSEC, GHSA and CVE records of the same flaw are folded, keeping
    the one that says how severe it is."""
    out: list[dict] = []
    seen: dict[str, int] = {}
    for e in sorted(entries, key=lambda e: (not e.get("severity"), e.get("id", ""))):
        names = [e.get("id", ""), *e.get("aliases", [])]
        if any(n in seen for n in names):
            continue
        for n in names:
            seen[n] = len(out)
        out.append(e)
    return out


# ---- the offline copy


class Mirror:
    """OSV's own export for one ecosystem, kept on this machine as a compact index."""

    def __init__(self, ecosystem: str, root: Path | None = None):
        self.ecosystem = ecosystem
        self.path = (root or home()) / f"{ecosystem}.json"
        self._data: dict | None = None

    @property
    def data(self) -> dict:
        if self._data is None:
            try:
                self._data = json.loads(self.path.read_text())
            except (OSError, ValueError):
                self._data = {}
        return self._data

    def ready(self) -> bool:
        return bool(self.data.get("packages") is not None and self.data.get("synced"))

    def lookup(self, name: str) -> list[dict]:
        return self.data.get("packages", {}).get(normalize(self.ecosystem, name), [])

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, separators=(",", ":")))
        os.replace(tmp, self.path)

    def _add(self, adv: dict) -> None:
        packages = self.data.setdefault("packages", {})
        for name, entry in compact(adv, self.ecosystem).items():
            rows = [r for r in packages.get(name, []) if r.get("id") != entry["id"]]
            if not entry.get("withdrawn"):
                rows.append(entry)
            if rows:
                packages[name] = rows
            else:
                packages.pop(name, None)

    def sync(self, fetch: Fetch = http_get, progress: Callable[[str], None] = print) -> dict:
        """Bring the copy up to date: the whole export the first time (or when far behind),
        otherwise only what changed since the last sync."""
        eco = ECOSYSTEMS[self.ecosystem]
        listing = fetch(f"{EXPORT}/{eco}/modified_id.csv", None) or b""
        rows = list(csv.reader(io.StringIO(listing.decode("utf-8", "replace"))))
        newest = rows[0][0] if rows and rows[0] else ""
        since = self.data.get("modified", "")
        changed = [r[1] for r in rows if len(r) == 2 and since and r[0] > since]
        if self.ready() and len(changed) <= 2000:
            progress(f"  {eco}: {len(changed)} advisories changed since the last sync")
            for i, vid in enumerate(changed, 1):
                raw = fetch(f"{EXPORT}/{eco}/{vid}.json", None)
                if raw:
                    self._add(json.loads(raw))
                if i % 200 == 0:
                    progress(f"    {i}/{len(changed)}")
            how = "updated"
        else:
            progress(f"  {eco}: downloading OSV's full export (once; later syncs fetch changes)")
            raw = fetch(f"{EXPORT}/{eco}/all.zip", None)
            if not raw:
                raise OSError(f"no OSV export for {eco}")
            self._data = {"packages": {}}
            with tempfile.TemporaryFile() as tmp:
                tmp.write(raw)
                del raw
                tmp.seek(0)
                with zipfile.ZipFile(tmp) as z:
                    names = [n for n in z.namelist() if n.endswith(".json")]
                    for n in names:
                        try:
                            self._add(json.loads(z.read(n)))
                        except ValueError:
                            continue
            changed = names
            how = "downloaded"
        self.data["modified"] = newest or since
        self.data["synced"] = time.time()
        self._save()
        packages = len(self.data.get("packages", {}))
        progress(f"  {eco}: {how}, {packages} packages with advisories")
        return {"ecosystem": eco, "how": how, "advisories": len(changed), "packages": packages}


# ---- the check


class Answers:
    """Live answers kept for a day, and advisory details kept until OSV changes them."""

    def __init__(self, root: Path | None = None):
        self.path = (root or home()) / "answers.json"
        try:
            self.data = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.data = {}
        self.data.setdefault("asked", {})
        self.data.setdefault("advisories", {})

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, separators=(",", ":")))
        os.replace(tmp, self.path)


Package = tuple[str, str, str]  # ecosystem, name, exact version ("" when not known)


def _live(
    packages: list[Package], fetch: Fetch, answers: Answers, now: float
) -> dict[Package, list[dict]]:
    asked = answers.data["asked"]
    fresh = {
        p: asked[k]["ids"]
        for p in packages
        if (k := "|".join(p)) in asked and now - asked[k]["at"] < ANSWER_DAYS * 86400
    }
    todo = [p for p in packages if p not in fresh]
    for i in range(0, len(todo), BATCH):
        chunk = todo[i : i + BATCH]
        queries = []
        for eco, name, version in chunk:
            q: dict[str, Any] = {"package": {"name": name, "ecosystem": ECOSYSTEMS[eco]}}
            if version:
                q["version"] = version
            queries.append(q)
        raw = fetch(API, json.dumps({"queries": queries}).encode())
        results = json.loads(raw or b"{}").get("results", [])
        for p, r in zip(chunk, results, strict=False):
            vulns = (r or {}).get("vulns", [])
            ids = [[v.get("id", ""), v.get("modified", "")] for v in vulns]
            fresh[p] = ids
            asked["|".join(p)] = {"at": now, "ids": ids}
    # each advisory's details, read once from OSV's export and kept until it changes
    known = answers.data["advisories"]
    out: dict[Package, list[dict]] = {}
    for p, ids in fresh.items():
        eco, name, version = p
        rows = []
        for vid, modified in ids:
            if not vid.startswith("MAL-") and not version:
                continue  # without a version, only malware (which is the whole package) counts
            entry = known.get(f"{eco}|{vid}")
            if entry is None or (modified and entry.get("modified", "") < modified):
                raw = fetch(f"{EXPORT}/{ECOSYSTEMS[eco]}/{vid}.json", None)
                per = compact(json.loads(raw), eco) if raw else {}
                entry = per.get(normalize(eco, name)) or {"id": vid, "aliases": [], "summary": ""}
                entry["modified"] = modified or entry.get("modified", "")
                known[f"{eco}|{vid}"] = entry
            rows.append(entry)
        out[p] = _merge(rows)
    answers.save()
    return out


def _offline(packages: list[Package], mirrors: dict[str, Mirror]) -> dict[Package, list[dict]]:
    out: dict[Package, list[dict]] = {}
    for p in packages:
        eco, name, version = p
        rows = []
        for e in mirrors[eco].lookup(name):
            if is_malware(e) or (version and affects(e, eco, version)):
                rows.append(e)
        out[p] = _merge(rows)
    return out


def check(
    packages: list[Package],
    fetch: Fetch = http_get,
    root: Path | None = None,
    offline: bool = False,
    progress: Callable[[str], None] = lambda s: None,
) -> tuple[dict[Package, list[dict]], str]:
    """Advisories for each package, and where they came from: "live", "offline copy" or "".
    A package with a version gets every advisory for that version; one without, only malware."""
    if not packages:
        return {}, ""
    mirrors = {e: Mirror(e, root) for e in ECOSYSTEMS}
    if not offline:
        try:
            return _live(packages, fetch, Answers(root), time.time()), "live"
        except (OSError, ValueError) as e:
            progress(f"  OSV could not be reached ({str(e)[:120]})")
    needed = {p[0] for p in packages}
    if all(mirrors[e].ready() for e in needed):
        progress("  using the offline OSV copy")
        return _offline(packages, mirrors), "offline copy"
    progress("  no offline OSV copy yet: run `understanding osv-sync` once, or allow api.osv.dev")
    return {}, ""
