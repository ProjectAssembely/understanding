"""Online checks of a repo's dependencies against PyPI, npm and the OSV database.

Run by ``understanding registry`` (or ``analyze --registry``), never by default: it asks
pypi.org, registry.npmjs.org and OSV (see osv.py) about each package the manifests name. Only
package names and versions are sent. Nothing is installed or run.

What it looks for:

- **known malware**: an OSV advisory with a ``MAL-`` id (OpenSSF's malicious-packages data).
- **known vulnerabilities**: OSV advisories (CVE, GHSA, PYSEC) for the exact version the repo
  installs, where a pin or a lockfile says which version that is.
- **missing from the registry**: a name an attacker can claim, so the next install gets their
  code instead of your internal package (dependency confusion).
- **brand new**: first published days ago. Most new packages are fine; a new package whose
  name is one slip from a popular one is how typo-squats look.
- **npm install scripts**: a dependency that runs a program when it is installed.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any

from understanding import osv
from understanding.deps import normalize
from understanding.rules.common import not_shipped
from understanding.rules.dependencies import look_alike

Fetch = Callable[[str, bytes | None], Any]  # url, POST body -> parsed JSON (None for 404)

_HOSTS = ("https://pypi.org/", "https://registry.npmjs.org/", "https://api.osv.dev/")
NEW_DAYS = 30
MAX_PACKAGES = 400


def http_json(url: str, body: bytes | None = None) -> Any:
    if not url.startswith(_HOSTS):
        raise ValueError(f"refusing to fetch {url}")
    headers = {"User-Agent": "understanding", "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers)  # noqa: S310
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def _days_since(stamp: str | None, now: datetime) -> int | None:
    if not stamp:
        return None
    try:
        t = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=UTC)
    return max(0, (now - t).days)


def pypi_facts(name: str, fetch: Fetch, now: datetime) -> dict[str, Any]:
    data = fetch(f"https://pypi.org/pypi/{urllib.parse.quote(name)}/json", None)
    if data is None:
        return {"exists": False}
    uploads = [
        f.get("upload_time_iso_8601")
        for files in (data.get("releases") or {}).values()
        for f in files or []
        if f.get("upload_time_iso_8601")
    ]
    first = min(uploads) if uploads else None
    info = data.get("info") or {}
    return {
        "exists": True,
        "releases": len(data.get("releases") or {}),
        "first_published": first,
        "age_days": _days_since(first, now),
        "latest": info.get("version"),
        "summary": (info.get("summary") or "")[:200],
    }


def npm_facts(name: str, fetch: Fetch, now: datetime) -> dict[str, Any]:
    quoted = name.replace("/", "%2F") if name.startswith("@") else urllib.parse.quote(name)
    data = fetch(f"https://registry.npmjs.org/{quoted}", None)
    if data is None:
        return {"exists": False}
    times = data.get("time") or {}
    latest = (data.get("dist-tags") or {}).get("latest")
    scripts = ((data.get("versions") or {}).get(latest) or {}).get("scripts") or {}
    hooks = {k: v for k, v in scripts.items() if k in ("preinstall", "install", "postinstall")}
    # npm replaces a package it removed for malware with an empty "security holding" one
    held = (
        str(latest or "").endswith("-security")
        or "security holding package" in str(data.get("description") or "").lower()
    )
    return {
        "exists": True,
        "taken_down": held,
        "releases": len(data.get("versions") or {}),
        "first_published": times.get("created"),
        "age_days": _days_since(times.get("created"), now),
        "latest": latest,
        "summary": (data.get("description") or "")[:200],
        "install_scripts": hooks,
    }


_NOT_REGISTRY = ("file:", "link:", "workspace:", "git", "http:", "https:", "github:", "npm:")


def _as_bytes(fetch: Fetch) -> osv.Fetch:
    """A JSON fetcher (as tests give) turned into the raw one osv.py takes."""

    def get(url: str, body: bytes | None) -> bytes | None:
        got = fetch(url, body)
        return None if got is None else json.dumps(got).encode()

    return get


_RANK = {"critical": 4, "high": 3, "medium": 2, "": 2, "low": 1}


def check(
    data: dict[str, Any],
    fetch: Fetch = http_json,
    now: datetime | None = None,
    progress: Callable[[str], None] = lambda s: None,
    osv_fetch: osv.Fetch | None = None,
    osv_root: Any = None,
    offline: bool = False,
) -> dict[str, Any]:
    """Look up every dependency, record the facts under each one, and add findings.
    ``offline`` skips PyPI and npm and asks only the offline OSV copy."""
    now = now or datetime.now(UTC)
    deps = data.get("dependencies") or []
    unique: dict[tuple[str, str], str] = {}
    for d in deps:
        spec = str(d.get("spec", "")).strip().lower()
        if spec.startswith(_NOT_REGISTRY) or "/" in spec and not spec.startswith("@"):
            continue  # fetched from a path, a git host or a URL, not the registry
        unique.setdefault((d["ecosystem"], normalize(d["ecosystem"], d["name"])), d["name"])
    keys = list(unique)[:MAX_PACKAGES]
    # the exact version installed, where the manifest pins it or a lockfile says it
    version: dict[tuple[str, str], str] = {}
    for d in deps:
        key = (d["ecosystem"], normalize(d["ecosystem"], d["name"]))
        if d.get("version") and key in unique:
            version.setdefault(key, d["version"])
    where = "OSV" if offline else "PyPI, npm and OSV"
    progress(f"  asking {where} about {len(keys)} packages ({len(version)} with exact versions)")

    def one(key: tuple[str, str]) -> tuple[tuple[str, str], dict]:
        eco, _ = key
        try:
            facts = (pypi_facts if eco == "pypi" else npm_facts)(unique[key], fetch, now)
        except (OSError, ValueError) as e:
            facts = {"error": str(e)[:200]}
        return key, facts

    if offline:
        facts = {k: {} for k in keys}
    else:
        with ThreadPoolExecutor(max_workers=8) as pool:
            facts = dict(pool.map(one, keys))
    if osv_fetch is None:
        osv_fetch = osv.http_get if fetch is http_json else _as_bytes(fetch)
    asked = [(e, unique[(e, n)], version.get((e, n), "")) for e, n in keys]
    found, source = osv.check(asked, osv_fetch, osv_root, offline, progress)
    advisories = {(e, normalize(e, n)): rows for (e, n, _), rows in found.items()}

    counts: dict[str, Any] = {
        "checked": len(keys),
        "malicious": 0,
        "vulnerable": 0,
        "missing": 0,
        "new": 0,
        "scripts": 0,
        "unversioned": len(keys) - len(version),
        "osv": source,
    }
    findings = data.setdefault("findings", [])
    seen: set[tuple[str, str]] = set()
    for d in deps:
        key = (d["ecosystem"], normalize(d["ecosystem"], d["name"]))
        f = facts.get(key)
        if f is None:
            continue
        rows = advisories.get(key, [])
        ids = [r["id"] for r in rows if osv.is_malware(r)]
        vulns = [r for r in rows if not osv.is_malware(r)]
        d["registry"] = {
            **f,
            "malicious": ids,
            "version": version.get(key, ""),
            "safe_version": osv.first_safe(d["ecosystem"], version.get(key, ""), vulns)
            if vulns
            else "",
            "vulnerabilities": [
                {k: r.get(k) for k in ("id", "aliases", "severity", "summary", "fixed")}
                for r in vulns
            ],
        }
        if key in seen:
            continue  # the same package in several manifests: one finding is enough
        seen.add(key)
        where = "PyPI" if d["ecosystem"] == "pypi" else "npm"
        squat = look_alike(d["ecosystem"], d["name"])

        def add(severity: str, message: str, d: dict = d) -> None:
            if severity != "low" and not_shipped(d["path"]):
                severity, message = "low", message + " (in tests, docs or examples)"
            findings.append(
                {
                    "rule_id": "SEC-DEPENDENCY",
                    "severity": severity,
                    "message": message,
                    "evidence": [
                        {
                            "path": d["path"],
                            "line": d["line"],
                            "snippet": f"{d['name']} {d.get('spec', '')}".strip(),
                            "commit_sha": data.get("commit_sha", ""),
                        }
                    ],
                    "kind": "security",
                    "node": None,
                    "source": "registry",
                }
            )

        if ids:
            counts["malicious"] += 1
            add("high", f"depends on '{d['name']}', a known malicious {where} package ({ids[0]})")
            continue
        if vulns:
            counts["vulnerable"] += 1
            worst = max(vulns, key=lambda r: _RANK.get(r.get("severity", ""), 2))
            sev = {"critical": "high", "high": "high", "low": "low"}.get(
                worst.get("severity", ""), "medium"
            )
            label = next((a for a in worst.get("aliases", []) if a.startswith("CVE-")), worst["id"])
            safe = osv.first_safe(d["ecosystem"], version[key], vulns)
            what = (
                "a known vulnerability"
                if len(vulns) == 1
                else f"{len(vulns)} known vulnerabilities, the worst"
            )
            fix = (
                f"; {safe} fixes {'it' if len(vulns) == 1 else 'all of them'}"
                if safe
                else "; no release fixes " + ("it" if len(vulns) == 1 else "all of them") + " yet"
            )
            summary = f": {worst['summary']}" if worst.get("summary") else ""
            add(
                sev,
                f"uses '{d['name']}' {version[key]}, which has {what} {label}{summary}{fix}",
            )
        if f.get("taken_down"):
            counts["malicious"] += 1
            add(
                "high",
                f"depends on '{d['name']}', which npm took down and replaced with a security "
                "placeholder: it was found to be malicious",
            )
            continue
        if f.get("exists") is False:
            counts["missing"] += 1
            add(
                "low" if d.get("dev") else "medium",
                f"depends on '{d['name']}', which is not on {where}: anyone can publish that "
                "name, and the next install would get their code (dependency confusion)",
            )
            continue
        age = f.get("age_days")
        if age is not None and age <= NEW_DAYS:
            counts["new"] += 1
            if squat:
                add(
                    "high",
                    f"depends on '{d['name']}', first published {age} days ago and one slip "
                    f"away from the popular package '{squat}': how a typo-squat looks",
                )
            else:
                add("low", f"depends on '{d['name']}', first published {age} days ago")
        elif squat and (f.get("releases") or 0) <= 3:
            add(
                "medium",
                f"depends on '{d['name']}', one slip away from the popular package '{squat}' "
                f"and with only {f.get('releases')} releases",
            )
        if f.get("install_scripts"):
            counts["scripts"] += 1
            hooks = ", ".join(f["install_scripts"])
            add("low", f"depends on '{d['name']}', which runs a script when installed ({hooks})")
    return counts
