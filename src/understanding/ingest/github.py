"""Fetch a GitHub repository through the REST API into memory.

Three requests per repo: repo metadata, ref -> commit SHA, and the tarball at that SHA.
Set ``GITHUB_TOKEN`` to raise the rate limit from 60 to 5,000 requests an hour.
"""

from __future__ import annotations

import json
import os
import re
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass

from understanding.ingest.archive import read_archive
from understanding.ingest.limits import Limits, Snapshot

API = "https://api.github.com"
_NAME = r"[A-Za-z0-9_.-]+"
_REF_RE = re.compile(rf"^(?:https://github\.com/)?({_NAME})/({_NAME}?)(?:\.git)?/?(?:@(.+))?$")

# (url, headers) -> response body. Swappable so tests never touch the network.
Transport = Callable[[str, dict[str, str]], bytes]


class IngestError(RuntimeError):
    pass


@dataclass(frozen=True)
class RepoRef:
    owner: str
    name: str
    ref: str | None = None

    @property
    def full_name(self) -> str:
        return f"{self.owner}/{self.name}"


def parse_repo_ref(text: str) -> RepoRef:
    """Accept ``owner/name``, ``owner/name@ref`` or a github.com URL."""
    m = _REF_RE.match(text.strip())
    if not m or not m.group(2):
        raise IngestError(f"not a repo reference: {text!r} (expected owner/name[@ref])")
    return RepoRef(m.group(1), m.group(2), m.group(3))


def urllib_transport(url: str, headers: dict[str, str]) -> bytes:
    if not url.startswith(API + "/"):
        raise IngestError(f"refusing non-GitHub-API URL: {url}")
    req = urllib.request.Request(url, headers=headers)  # noqa: S310 (scheme checked above)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310
            return resp.read()
    except urllib.error.HTTPError as e:
        raise IngestError(f"GitHub API {e.code} for {url}: {e.reason}") from e


def _headers(token: str | None) -> dict[str, str]:
    h = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "understanding",
    }
    if token:
        h["Authorization"] = f"Bearer {token}"
    return h


def fetch_github(
    ref: RepoRef,
    *,
    limits: Limits = Limits(),  # noqa: B008
    token: str | None = None,
    transport: Transport = urllib_transport,
) -> Snapshot:
    token = token if token is not None else os.environ.get("GITHUB_TOKEN")
    h = _headers(token)
    repo = json.loads(transport(f"{API}/repos/{ref.full_name}", h))
    wanted = ref.ref or repo["default_branch"]
    commit = json.loads(transport(f"{API}/repos/{ref.full_name}/commits/{wanted}", h))
    sha = commit["sha"]
    tarball = transport(f"{API}/repos/{ref.full_name}/tarball/{sha}", h)
    snap = read_archive(tarball, repo=ref.full_name, commit_sha=sha, limits=limits, strip_top=True)
    snap.metadata = {
        "ref": wanted,
        "created_at": repo.get("created_at"),
        "pushed_at": repo.get("pushed_at"),
        "stars": repo.get("stargazers_count"),
        "forks": repo.get("forks_count"),
        "owner_type": repo.get("owner", {}).get("type"),
        "private": repo.get("private"),
        "fork": repo.get("fork"),
    }
    return snap
