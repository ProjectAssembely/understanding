"""What a repo says it is for: the one-line description in its manifest and the opening
paragraph of its README. Read as text; nothing is run."""

from __future__ import annotations

import json
import re
import tomllib
from typing import Any

READMES = ("readme.md", "readme.rst", "readme.txt", "readme")
MAX = 600

_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_REF = re.compile(r"\[([^\]]+)\]\[[^\]]*\]")
_HTML = re.compile(r"<[^>]+>")
_EMPH = re.compile(r"(\*\*|__|\*|`)")
_RST_ROLE = re.compile(r":\w+:`([^`]*)`")


def _description(texts: dict[str, str]) -> str:
    for path in ("pyproject.toml", "package.json", "setup.cfg"):
        text = texts.get(path)
        if not text:
            continue
        try:
            if path == "pyproject.toml":
                data: Any = tomllib.loads(text)
                desc = data.get("project", {}).get("description") or (
                    data.get("tool", {}).get("poetry", {}).get("description")
                )
            elif path == "package.json":
                desc = json.loads(text).get("description")
            else:
                m = re.search(r"^description\s*=\s*(.+)$", text, re.M)
                desc = m.group(1) if m else None
        except (ValueError, AttributeError, tomllib.TOMLDecodeError):
            desc = None
        if isinstance(desc, str) and desc.strip():
            return " ".join(desc.split())[:MAX]
    return ""


def _clean(par: str) -> str:
    par = _RST_ROLE.sub(r"\1", par)
    par = _LINK.sub(r"\1", par)
    par = _REF.sub(r"\1", par)
    par = _HTML.sub("", par)
    par = _EMPH.sub("", par)
    return " ".join(par.split())


def _first_paragraph(text: str) -> str:
    """The first paragraph of prose: no headings, badges, HTML blocks, lists, tables or code."""
    fenced = False
    block: list[str] = []
    paragraphs: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced:
            continue
        skip = (
            not line
            or line.startswith(("#", "![", "[![", "<", "|", ".. ", ":", "---", "* ", "- ", ">"))
            or re.fullmatch(r"[=\-~^*#]{3,}", line) is not None
            or re.match(r"\d+\.\s", line) is not None
        )
        if skip:
            if block:
                paragraphs.append(" ".join(block))
                block = []
            continue
        block.append(line)
    if block:
        paragraphs.append(" ".join(block))
    for par in paragraphs:
        clean = _clean(par)
        # a row of links ("Quick start · Docs · Demo") is navigation, not a description
        parts = re.split(r"\s[·|•]\s", clean)
        if len(parts) >= 3 and sum(map(len, parts)) / len(parts) < 30:
            continue
        if len(clean) >= 40 and " " in clean:
            if len(clean) <= MAX:
                return clean
            cut = clean[:MAX]
            end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
            return cut[: end + 1] if end > 80 else cut.rstrip() + "…"
    return ""


def about(texts: dict[str, str]) -> dict[str, str]:
    """{"description": ..., "readme": ..., "readme_path": ...}, with empty values left out."""
    out: dict[str, str] = {}
    desc = _description(texts)
    if desc:
        out["description"] = desc
    readmes = sorted(
        (p for p in texts if p.rsplit("/", 1)[-1].lower() in READMES),
        key=lambda p: (p.count("/"), READMES.index(p.rsplit("/", 1)[-1].lower())),
    )
    for path in readmes[:1]:
        par = _first_paragraph(texts[path])
        if par:
            out["readme"] = par
            out["readme_path"] = path
    return out
