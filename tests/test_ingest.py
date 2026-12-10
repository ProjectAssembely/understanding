import io
import json
import tarfile
import zipfile

import pytest

from understanding.ingest.archive import read_archive
from understanding.ingest.github import IngestError, RepoRef, fetch_github, parse_repo_ref
from understanding.ingest.limits import Limits

SHA = "a" * 40


def make_tar(entries: dict[str, bytes], top: str = "octo-demo-aaaa", links=()) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        d = tarfile.TarInfo(top)
        d.type = tarfile.DIRTYPE
        tf.addfile(d)
        for name, data in entries.items():
            ti = tarfile.TarInfo(f"{top}/{name}" if top else name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
        for name, target in links:
            ti = tarfile.TarInfo(f"{top}/{name}")
            ti.type = tarfile.SYMTYPE
            ti.linkname = target
            tf.addfile(ti)
    return buf.getvalue()


# --- parse_repo_ref ---------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("octo/demo", RepoRef("octo", "demo")),
        ("octo/demo@v1.2", RepoRef("octo", "demo", "v1.2")),
        ("https://github.com/octo/demo", RepoRef("octo", "demo")),
        ("https://github.com/octo/demo.git", RepoRef("octo", "demo")),
        ("octo/my.repo-x@feature/a", RepoRef("octo", "my.repo-x", "feature/a")),
    ],
)
def test_parse_repo_ref(text, expected):
    assert parse_repo_ref(text) == expected


@pytest.mark.parametrize("text", ["demo", "octo/", "https://evil.example/octo/demo", ""])
def test_parse_repo_ref_rejects(text):
    with pytest.raises(IngestError):
        parse_repo_ref(text)


# --- read_archive -----------------------------------------------------------


def test_tar_strips_top_and_separates_binaries():
    data = make_tar({"README.md": b"# hi\n", "pkg/app.py": b"print(1)\n", "bin/x": b"\x00\x01"})
    snap = read_archive(data, repo="octo/demo", commit_sha=SHA, strip_top=True)
    assert sorted(f.path for f in snap.files) == ["README.md", "pkg/app.py"]
    assert snap.binaries == ["bin/x"]
    assert snap.skipped == []
    assert all(f.commit_sha == SHA for f in snap.files)


def test_symlinks_and_escaping_paths_are_skipped():
    data = make_tar({"ok.py": b"x = 1\n"}, links=[("key", "/home/u/.ssh/id_rsa")])
    snap = read_archive(data, repo="r", commit_sha=SHA, strip_top=True)
    assert [f.path for f in snap.files] == ["ok.py"]
    assert any("key: not a regular file" in s for s in snap.skipped)

    evil = make_tar({"../../etc/passwd": b"x"}, top="")
    snap = read_archive(evil, repo="r", commit_sha=SHA)
    assert snap.files == []
    assert any("unsafe path" in s for s in snap.skipped)


def test_limits_are_enforced():
    entries = {f"f{i}.py": b"x\n" for i in range(5)} | {"big.py": b"x" * 100}
    snap = read_archive(
        make_tar(entries),
        repo="r",
        commit_sha=SHA,
        strip_top=True,
        limits=Limits(max_files=3, max_file_bytes=50),
    )
    assert len(snap.files) == 3
    assert any("big.py: larger than" in s for s in snap.skipped)
    assert sum("file limit" in s for s in snap.skipped) == 2


def test_total_budget_stops_reading():
    entries = {f"f{i}.py": b"x" * 40 for i in range(5)}
    snap = read_archive(
        make_tar(entries),
        repo="r",
        commit_sha=SHA,
        strip_top=True,
        limits=Limits(max_total_bytes=100),
    )
    assert len(snap.files) == 2
    assert any("budget" in s for s in snap.skipped)


def test_zip_archive():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("setup.py", "from setuptools import setup\n")
        zf.writestr("dir/", "")
    snap = read_archive(buf.getvalue(), repo="sample", commit_sha=SHA)
    assert [f.path for f in snap.files] == ["setup.py"]


# --- fetch_github -----------------------------------------------------------


def fake_transport(calls):
    tarball = make_tar({"main.py": b"print('hi')\n"})

    def transport(url, headers):
        calls.append((url, headers))
        if url.endswith("/repos/octo/demo"):
            return json.dumps(
                {
                    "default_branch": "main",
                    "created_at": "2020-01-01T00:00:00Z",
                    "stargazers_count": 7,
                    "owner": {"type": "User"},
                }
            ).encode()
        if url.endswith("/commits/main"):
            return json.dumps({"sha": SHA}).encode()
        if url.endswith(f"/tarball/{SHA}"):
            return tarball
        raise AssertionError(url)

    return transport


def test_fetch_github_uses_default_branch_and_pins_sha():
    calls = []
    snap = fetch_github(RepoRef("octo", "demo"), token="t0k", transport=fake_transport(calls))
    assert snap.commit_sha == SHA
    assert [f.path for f in snap.files] == ["main.py"]
    assert snap.metadata["ref"] == "main"
    assert snap.metadata["stars"] == 7
    assert len(calls) == 3
    assert calls[-1][0].endswith(f"/tarball/{SHA}")  # tarball fetched by SHA, not branch
    assert all(h["Authorization"] == "Bearer t0k" for _, h in calls)


def test_fetch_github_without_token_sends_no_auth(monkeypatch):
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    calls = []
    fetch_github(RepoRef("octo", "demo"), transport=fake_transport(calls))
    assert all("Authorization" not in h for _, h in calls)


def test_directories_are_not_reported():
    snap = read_archive(make_tar({"a/b.py": b"x\n"}), repo="r", commit_sha=SHA, strip_top=True)
    assert snap.skipped == []
