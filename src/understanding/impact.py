"""Change impact: which places a diff changes, and everything that depends on them.

Works on an analysis of the code *after* the change (the pull request's head, or the working
tree): a line the diff adds or edits is a line of that code, so it falls inside a function,
class or module of the analysis. Removed lines are pinned to the line that now stands where
they were. Then the call graph is walked backwards: every place that calls a changed place,
directly or through others, may behave differently now.

Nothing here runs the repo's code. ``git diff`` reads the history; a GitHub pull request's
diff is fetched from the GitHub API.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import urllib.error
import urllib.request
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
# how far to follow callers; past this the link to the change is too thin to be useful
MAX_DEPTH = 6
_FOLLOW = {"calls"}
_TRUSTED = {"exact", "likely"}


@dataclass
class FileChange:
    path: str  # the file's path after the change ("" when it was deleted)
    old_path: str  # before the change ("" when it is new)
    status: str = "modified"  # added, deleted, renamed or modified
    lines: set[int] = field(default_factory=set)  # lines of the new file that changed
    added: int = 0
    removed: int = 0


def parse_diff(text: str) -> list[FileChange]:
    """Read a unified diff (``git diff``, a .patch file or GitHub's .diff).

    Hunk lengths are counted, so a removed line that reads ``-- x`` is never taken for the
    ``--- a/file`` header of the next file."""
    files: list[FileChange] = []
    cur: FileChange | None = None
    new_line = old_left = new_left = 0
    for raw in text.splitlines():
        if old_left > 0 or new_left > 0:  # inside a hunk
            if raw.startswith("+"):
                cur.lines.add(new_line)
                cur.added += 1
                new_line += 1
                new_left -= 1
            elif raw.startswith("-"):
                cur.lines.add(max(new_line, 1))  # the line now standing where it was
                cur.removed += 1
                old_left -= 1
            elif raw.startswith("\\"):
                pass  # "\ No newline at end of file"
            else:
                new_line += 1
                old_left -= 1
                new_left -= 1
            continue
        if raw.startswith("diff --git "):
            m = re.match(r"diff --git a/(.+?) b/(.+)$", raw)
            cur = FileChange(path=m.group(2) if m else "", old_path=m.group(1) if m else "")
            files.append(cur)
        elif raw.startswith("--- "):
            if cur is None or cur.lines or cur.added or cur.removed:
                cur = FileChange(path="", old_path="")  # a plain diff without git headers
                files.append(cur)
            old = _strip_prefix(raw[4:])
            cur.old_path = "" if old == "/dev/null" else old
        elif raw.startswith("+++ ") and cur is not None:
            new = _strip_prefix(raw[4:])
            cur.path = "" if new == "/dev/null" else new
        elif cur is None:
            continue
        elif raw.startswith("new file mode"):
            cur.status = "added"
        elif raw.startswith("deleted file mode"):
            cur.status = "deleted"
        elif raw.startswith("rename from "):
            cur.old_path, cur.status = raw[12:], "renamed"
        elif raw.startswith("rename to "):
            cur.path, cur.status = raw[10:], "renamed"
        else:
            m = _HUNK.match(raw)
            if m:
                old_left = int(m.group(2)) if m.group(2) is not None else 1
                new_line = int(m.group(3))
                new_left = int(m.group(4)) if m.group(4) is not None else 1
    for f in files:
        if not f.path and f.old_path:
            f.status = "deleted"
        elif f.path and not f.old_path:
            f.status = "added"
    return [f for f in files if f.path or f.old_path]


def _strip_prefix(p: str) -> str:
    p = p.split("\t", 1)[0].strip()
    if p.startswith(("a/", "b/")):
        return p[2:]
    return p


# -- where the diff comes from -------------------------------------------------------------


def diff_from_git(repo: Path, spec: str) -> str:
    """``git diff`` of a range (``main..feature``, ``HEAD~3``) in a local clone. Only git runs:
    no external diff or textconv programs and no fsmonitor hook, which a cloned repo's own
    config could otherwise name."""
    if not spec or spec.startswith("-"):
        raise ValueError(f"not a git range: {spec!r}")
    args = [
        "git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
        "-C", str(repo), "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", spec, "--",
    ]  # fmt: skip
    out = subprocess.run(args, check=True, capture_output=True, timeout=120)  # noqa: S603
    return out.stdout.decode("utf-8", errors="replace")


_PR = re.compile(
    r"^(?:https://github\.com/)?([\w.-]+)/([\w.-]+)(?:#|/pull/)(\d+)/?$",
)


def diff_from_pr(ref: str, token: str | None = None) -> tuple[str, dict[str, Any]]:
    """A GitHub pull request's diff and basic facts, from ``owner/name#12`` or its URL."""
    m = _PR.match(ref.strip())
    if not m:
        raise ValueError(f"not a pull request: {ref!r} (expected owner/name#N or its URL)")
    owner, name, number = m.groups()
    url = f"https://api.github.com/repos/{owner}/{name}/pulls/{number}"
    token = token if token is not None else os.environ.get("GITHUB_TOKEN")
    headers = {"User-Agent": "understanding", "X-GitHub-Api-Version": "2022-11-28"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    def get(accept: str) -> bytes:
        req = urllib.request.Request(url, headers={**headers, "Accept": accept})  # noqa: S310
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310
                return resp.read()
        except urllib.error.HTTPError as e:
            raise ValueError(f"GitHub API {e.code} for {url}: {e.reason}") from e

    info = json.loads(get("application/vnd.github+json"))
    diff = get("application/vnd.github.diff").decode("utf-8", errors="replace")
    facts = {
        "pr": f"{owner}/{name}#{number}",
        "title": info.get("title", ""),
        "url": info.get("html_url", ""),
        "base": info.get("base", {}).get("sha", ""),
        "head": info.get("head", {}).get("sha", ""),
    }
    return diff, facts


# -- from lines to places ------------------------------------------------------------------

_DEPTH = {"module": 1, "package": 1, "class": 2, "function": 3}


def _match_paths(changes: list[FileChange], sources: set[str]) -> dict[str, str]:
    """Diff path -> analysis path. An analysis of ``repo/src`` names files without ``src/``,
    so a diff path also matches an analysis path it ends with, when only one does."""
    out: dict[str, str] = {}
    for c in changes:
        if not c.path:
            continue
        if c.path in sources:
            out[c.path] = c.path
            continue
        hits = [s for s in sources if c.path.endswith("/" + s)]
        if len(hits) == 1:
            out[c.path] = hits[0]
    return out


def changed_places(data: dict[str, Any], changes: list[FileChange]) -> dict[str, dict[str, Any]]:
    """The innermost function, class or module around each changed line."""
    by_path: dict[str, list[dict[str, Any]]] = {}
    for n in data.get("nodes", []):
        if n.get("path") and n.get("kind") in _DEPTH:
            by_path.setdefault(n["path"], []).append(n)
    paths = _match_paths(changes, set(by_path) | set(data.get("sources", {})))
    places: dict[str, dict[str, Any]] = {}
    for c in changes:
        path = paths.get(c.path)
        if path is None:
            continue
        nodes = by_path.get(path, [])
        for line in sorted(c.lines):
            best = None
            for n in nodes:
                start = n.get("line_start") or 1
                end = n.get("line_end") or start
                if n["kind"] in ("module", "package"):
                    start, end = 1, 10**9
                if start <= line <= end:
                    key = (_DEPTH[n["kind"]], start)  # innermost: deepest kind, latest start
                    if best is None or key > best[0]:
                        best = (key, n)
            if best is None:
                continue
            node = best[1]
            p = places.setdefault(
                node["id"], {"node": node["id"], "path": path, "lines": [], "status": c.status}
            )
            p["lines"].append(line)
        if c.status == "added":
            for n in nodes:  # a new file: everything in it is new
                places.setdefault(
                    n["id"], {"node": n["id"], "path": path, "lines": [], "status": "added"}
                )
    for p in places.values():
        p["lines"] = _ranges(sorted(set(p["lines"])))
    return places


def _ranges(lines: list[int]) -> list[list[int]]:
    out: list[list[int]] = []
    for ln in lines:
        if out and ln == out[-1][1] + 1:
            out[-1][1] = ln
        else:
            out.append([ln, ln])
    return out


# -- from places to everything that depends on them ----------------------------------------


def dependents(
    data: dict[str, Any], changed: set[str], max_depth: int = MAX_DEPTH
) -> dict[str, dict[str, Any]]:
    """Places that call a changed place, directly or through others, nearest first.

    Each gets its distance in calls and the place it reaches the change through. A changed
    class or module counts as changed for everything defined in it, so a caller of a method
    of a changed class is affected too."""
    children: dict[str, list[str]] = {}
    for n in data.get("nodes", []):
        if n.get("parent"):
            children.setdefault(n["parent"], []).append(n["id"])
    callers: dict[str, list[str]] = {}
    for e in data.get("edges", []):
        if e["kind"] in _FOLLOW and e.get("confidence") in _TRUSTED and e["source"] != e["target"]:
            callers.setdefault(e["target"], []).append(e["source"])
    # a changed function changes what its class and module do, but not the other way round:
    # only the changed place itself (and, for a class, its methods) are where the walk starts
    start: set[str] = set()
    for c in changed:
        start.add(c)
        kind = next((n["kind"] for n in data["nodes"] if n["id"] == c), "")
        if kind == "class":
            start.update(children.get(c, []))
    seen: dict[str, dict[str, Any]] = {}
    todo = deque((s, 0, s) for s in start)
    done = set(start)
    while todo:
        node, depth, via = todo.popleft()
        if depth >= max_depth:
            continue
        for caller in callers.get(node, ()):
            if caller in done:
                continue
            done.add(caller)
            seen[caller] = {"node": caller, "distance": depth + 1, "via": node}
            todo.append((caller, depth + 1, node))
    return seen


def compute(
    data: dict[str, Any],
    diff: str,
    source: dict[str, Any] | None = None,
    max_depth: int = MAX_DEPTH,
) -> dict[str, Any]:
    """The impact of a diff on an analysis, as stored under ``analysis["impact"]``."""
    changes = parse_diff(diff)
    places = changed_places(data, changes)
    # module-level edits change the module; its functions are not changed by that alone
    affected = dependents(data, set(places), max_depth)
    entry = {ep["node"]: ep for ep in data.get("entry_points", [])}
    reached_entries = [
        {"node": nid, "kind": entry[nid]["kind"], "detail": entry[nid]["detail"]}
        for nid in [*places, *affected]
        if nid in entry
    ]
    touched = set(places) | set(affected)
    effects = sorted(
        {(f["node"], f["category"]) for f in data.get("effects", []) if f["node"] in touched}
    )
    known = set(data.get("sources", {}))
    matched = _match_paths(changes, known)
    # findings on the very lines the diff touches: what a reviewer should read first
    touched_lines = {(matched[c.path], ln) for c in changes if c.path in matched for ln in c.lines}
    in_change = [
        i
        for i, f in enumerate(data.get("findings", []))
        if any((ev["path"], ev["line"]) in touched_lines for ev in f.get("evidence", []))
    ]
    return {
        "source": source or {},
        "files": [
            {
                "path": c.path or c.old_path,
                "old_path": c.old_path,
                "status": c.status,
                "added": c.added,
                "removed": c.removed,
                "analysed": (c.path in matched),
            }
            for c in changes
        ],
        "changed": sorted(places.values(), key=lambda p: (p["path"], p["node"])),
        "affected": sorted(affected.values(), key=lambda a: (a["distance"], a["node"])),
        "entry_points": reached_entries,
        "effects": [{"node": n, "category": c} for n, c in effects],
        "findings": in_change,  # indexes into analysis["findings"]
    }
