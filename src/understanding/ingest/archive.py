"""Read tar and zip archives entirely in memory. Nothing is extracted to disk.

Only regular files are read. Symlinks, hard links, devices and paths that escape the
archive root are skipped and reported, never followed.
"""

from __future__ import annotations

import io
import tarfile
import zipfile
from collections.abc import Iterator
from pathlib import PurePosixPath

from understanding.adapters.base import SourceFile
from understanding.ingest.limits import Limits, Snapshot, looks_binary


def _clean_path(name: str, strip_top: bool) -> str | None:
    p = PurePosixPath(name)
    parts = p.parts[1:] if strip_top else p.parts
    if not parts or p.is_absolute() or ".." in parts:
        return None
    return "/".join(parts)


def _tar_members(data: bytes) -> Iterator[tuple[str, int, bool, callable]]:
    tf = tarfile.open(fileobj=io.BytesIO(data), mode="r:*")
    for m in tf:
        if m.isdir():
            continue
        yield m.name, m.size, m.isfile(), (lambda m=m: tf.extractfile(m).read())


def _zip_members(data: bytes, password: bytes | None) -> Iterator[tuple[str, int, bool, callable]]:
    zf = zipfile.ZipFile(io.BytesIO(data))
    for info in zf.infolist():
        is_file = not info.is_dir() and (info.external_attr >> 16) & 0o170000 in (0, 0o100000)
        yield info.filename, info.file_size, is_file, (lambda i=info: zf.read(i, pwd=password))


def read_archive(
    data: bytes,
    *,
    repo: str,
    commit_sha: str,
    limits: Limits = Limits(),  # noqa: B008
    strip_top: bool = False,
    password: bytes | None = None,
) -> Snapshot:
    """Load an archive's regular files into a Snapshot, applying ``limits``.

    ``strip_top`` drops the first path component, as GitHub tarballs wrap
    everything in ``owner-repo-sha/``.
    """
    snap = Snapshot(repo=repo, commit_sha=commit_sha)
    members = (
        _zip_members(data, password) if zipfile.is_zipfile(io.BytesIO(data)) else _tar_members(data)
    )
    total = 0
    for name, size, is_file, read in members:
        if name.endswith("/"):
            continue
        path = _clean_path(name, strip_top)
        if path is None:
            snap.skipped.append(f"{name}: unsafe path")
            continue
        if not is_file:
            snap.skipped.append(f"{path}: not a regular file")
            continue
        if size > limits.max_file_bytes:
            snap.skipped.append(f"{path}: larger than {limits.max_file_bytes} bytes")
            snap.oversized.append((path, size))
            continue
        total += size
        if total > limits.max_total_bytes:
            snap.skipped.append(f"{path}: archive budget of {limits.max_total_bytes} bytes used up")
            break
        content = read()
        if looks_binary(content):
            snap.binaries.append(path)
            continue
        if len(snap.files) >= limits.max_files:
            snap.skipped.append(f"{path}: file limit of {limits.max_files} reached")
            continue
        snap.files.append(SourceFile(path=path, content=content, commit_sha=commit_sha))
    return snap
