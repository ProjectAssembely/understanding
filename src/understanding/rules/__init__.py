"""Detect stage: run every rule over an analysis and its files, and add the findings.

Also reads packaging files for the entry points a language adapter cannot see in code
(console scripts in ``pyproject.toml``, ``setup.cfg`` and ``setup.py``).
"""

from __future__ import annotations

import ast
import configparser
import re
import tomllib

from understanding import deps as deplist
from understanding.rules import bugs, dependencies, javascript, security
from understanding.rules.common import Context
from understanding.schema import Analysis, EntryKind, EntryPoint


def detect(
    analysis: Analysis,
    texts: dict[str, str],
    binaries: list[str],
    oversized: list[tuple[str, int]] | None = None,
) -> None:
    """Fill in ``analysis.findings`` (and packaging entry points). Never runs repo code."""
    ctx = Context.build(analysis, texts, binaries)
    ctx.oversized = oversized or []
    for rule in security.RULES:
        rule(ctx)
    javascript.check(ctx)
    found = deplist.collect(texts)
    analysis.dependencies = [d.__dict__ | {} for d in found]
    dependencies.check(ctx, found)
    bugs.check(ctx)
    seen: set[tuple] = set()
    for f in ctx.findings:
        key = (f.rule_id, f.evidence[0].path, f.evidence[0].line, f.message)
        if key not in seen:
            seen.add(key)
            analysis.findings.append(f)
    _console_scripts(ctx)


def _console_scripts(ctx: Context) -> None:
    ids = {n.id for n in ctx.analysis.nodes}
    found: list[tuple[str, str, str, int]] = []  # name, target, path, line
    for path, text in ctx.texts.items():
        name = path.rsplit("/", 1)[-1]
        if name == "pyproject.toml":
            try:
                data = tomllib.loads(text)
            except tomllib.TOMLDecodeError:
                continue
            scripts = {
                **(data.get("project", {}).get("scripts") or {}),
                **(data.get("tool", {}).get("poetry", {}).get("scripts") or {}),
            }
            for k, v in scripts.items():
                if isinstance(v, str):
                    found.append((k, v, path, _line(text, k)))
        elif name == "setup.cfg":
            cp = configparser.ConfigParser()
            try:
                cp.read_string(text)
                block = cp.get("options.entry_points", "console_scripts", fallback="")
            except configparser.Error:
                continue
            for line in block.splitlines():
                if "=" in line:
                    k, v = (x.strip() for x in line.split("=", 1))
                    found.append((k, v, path, _line(text, k)))
        elif name == "setup.py" and path in ctx.py:
            for node in ast.walk(ctx.py[path].tree):
                if isinstance(node, ast.Constant) and isinstance(node.value, str):
                    m = re.fullmatch(r"\s*([\w.\-]+)\s*=\s*([\w.]+:[\w.]+)\s*", node.value)
                    if m:
                        found.append((m.group(1), m.group(2), path, node.lineno))
    for script, target, path, line in found:
        target = target.split("[")[0].strip()
        node = target if target in ids else target.split(":")[0]
        if node not in ids:
            continue
        ev = ctx.evidence(path, line)
        detail = f"installed command '{script}'"
        ctx.analysis.entry_points.append(EntryPoint(node, EntryKind.SCRIPT, detail, ev))


def _line(text: str, needle: str) -> int:
    for i, line in enumerate(text.splitlines(), 1):
        if needle in line:
            return i
    return 1
