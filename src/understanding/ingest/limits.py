"""Size limits and the in-memory result of an ingest."""

from __future__ import annotations

from dataclasses import dataclass, field

from understanding.adapters.base import SourceFile


@dataclass(frozen=True)
class Limits:
    max_files: int = 200  # text files kept for analysis
    max_file_bytes: int = 1_000_000
    max_total_bytes: int = 50_000_000  # decompressed archive budget (guards against tar bombs)


@dataclass
class Snapshot:
    """Everything ingest learned about one repo at one commit."""

    repo: str
    commit_sha: str
    files: list[SourceFile] = field(default_factory=list)
    binaries: list[str] = field(default_factory=list)  # listed, not parsed
    skipped: list[str] = field(default_factory=list)  # "path: reason"
    oversized: list[tuple[str, int]] = field(default_factory=list)  # (path, bytes) too big to read
    metadata: dict = field(default_factory=dict)


def looks_binary(data: bytes) -> bool:
    """Treat content with NUL bytes in the first 8 KB as binary, like git does."""
    return b"\x00" in data[:8192]
