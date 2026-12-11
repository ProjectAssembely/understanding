"""Online checks of a repo's dependencies against PyPI, npm and the OSV malware database.

Run by ``understanding registry`` (or ``analyze --registry``), never by default: it asks
pypi.org, registry.npmjs.org and api.osv.dev about each package the manifests name. Only
package names are sent. Nothing is downloaded or installed.

What it looks for:

- **known malware**: an OSV advisory with a ``MAL-`` id (OpenSSF's malicious-packages data).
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


def osv_malicious(packages: list[tuple[str, str]], fetch: Fetch) -> dict[tuple[str, str], list]:
    """(ecosystem, name) -> the MAL- advisory ids OSV holds for that package name."""
    out: dict[tuple[str, str], list] = {}
    eco = {"pypi": "PyPI", "npm": "npm"}
    for i in range(0, len(packages), 500):
        chunk = packages[i : i + 500]
        body = {"queries": [{"package": {"name": n, "ecosystem": eco[e]}} for e, n in chunk]}
        res = fetch("https://api.osv.dev/v1/querybatch", json.dumps(body).encode())
        for (e, n), r in zip(chunk, (res or {}).get("results", []), strict=False):
            ids = [
                v["id"] for v in (r or {}).get("vulns", []) if v.get("id", "").startswith("MAL-")
            ]
            if ids:
                out[(e, n)] = ids
    return out


_NOT_REGISTRY = ("file:", "link:", "workspace:", "git", "http:", "https:", "github:", "npm:")


def check(
    data: dict[str, Any],
    fetch: Fetch = http_json,
    now: datetime | None = None,
    progress: Callable[[str], None] = lambda s: None,
) -> dict[str, int]:
    """Look up every dependency, record the facts under each one, and add findings."""
    now = now or datetime.now(UTC)
    deps = data.get("dependencies") or []
    unique: dict[tuple[str, str], str] = {}
    for d in deps:
        spec = str(d.get("spec", "")).strip().lower()
        if spec.startswith(_NOT_REGISTRY) or "/" in spec and not spec.startswith("@"):
            continue  # fetched from a path, a git host or a URL, not the registry
        unique.setdefault((d["ecosystem"], normalize(d["ecosystem"], d["name"])), d["name"])
    keys = list(unique)[:MAX_PACKAGES]
    progress(f"  asking PyPI, npm and OSV about {len(keys)} packages")

    def one(key: tuple[str, str]) -> tuple[tuple[str, str], dict]:
        eco, _ = key
        try:
            facts = (pypi_facts if eco == "pypi" else npm_facts)(unique[key], fetch, now)
        except (OSError, ValueError) as e:
            facts = {"error": str(e)[:200]}
        return key, facts

    with ThreadPoolExecutor(max_workers=8) as pool:
        facts = dict(pool.map(one, keys))
    try:
        mal = osv_malicious([(e, unique[(e, n)]) for e, n in keys], fetch)
    except (OSError, ValueError) as e:
        mal = {}
        progress(f"  OSV could not be reached: {e}")
    mal = {(e, normalize(e, n)): ids for (e, n), ids in mal.items()}

    counts = {"checked": len(keys), "malicious": 0, "missing": 0, "new": 0, "scripts": 0}
    findings = data.setdefault("findings", [])
    seen: set[tuple[str, str]] = set()
    for d in deps:
        key = (d["ecosystem"], normalize(d["ecosystem"], d["name"]))
        f = facts.get(key)
        if f is None:
            continue
        ids = mal.get(key, [])
        d["registry"] = {**f, "malicious": ids}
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
