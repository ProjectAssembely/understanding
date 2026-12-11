"""The packages a repo asks to install, read from its manifests (never by running anything).

Python: requirements*.txt (and requirements/*.txt), pyproject.toml (PEP 621 and Poetry),
setup.cfg and the literal ``install_requires`` of setup.py. npm: package.json.
"""

from __future__ import annotations

import ast
import configparser
import json
import re
import tomllib
from dataclasses import dataclass

_REQ_NAME = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$")
_NPM_NAME = re.compile(r"^(@[a-z0-9][\w.-]*/)?[a-z0-9][\w.-]*$", re.IGNORECASE)


@dataclass(frozen=True)
class Dependency:
    ecosystem: str  # "pypi" or "npm"
    name: str  # as written; compare with normalize()
    spec: str  # version range, URL or "" when none
    path: str  # the manifest
    line: int
    dev: bool = False  # only for development: tests, docs, tooling


def normalize(ecosystem: str, name: str) -> str:
    """PyPI treats case, "-", "_" and "." alike (PEP 503); npm names are lower case."""
    if ecosystem == "pypi":
        return re.sub(r"[-_.]+", "-", name).lower()
    return name.lower()


def _line_of(text: str, needle: str) -> int:
    i = text.find(needle)
    return text.count("\n", 0, i) + 1 if i >= 0 else 1


def _requirement(text: str) -> tuple[str, str] | None:
    """``name[extra]>=1.0; marker`` -> (name, spec). Options, paths and URLs give None."""
    text = text.split("#", 1)[0].strip()
    if not text or text.startswith(("-", ".", "/")) or "://" in text.split(";")[0].split("@")[0]:
        return None
    m = _REQ_NAME.match(text)
    if not m:
        return None
    return m.group(1), m.group(3).split(";", 1)[0].strip()


def _requirements_txt(path: str, text: str, dev: bool) -> list[Dependency]:
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        r = _requirement(line)
        if r:
            out.append(Dependency("pypi", r[0], r[1], path, i, dev))
    return out


def _pyproject(path: str, text: str) -> list[Dependency]:
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return []
    out = []

    def add(req: str, dev: bool) -> None:
        r = _requirement(req)
        if r:
            out.append(Dependency("pypi", r[0], r[1], path, _line_of(text, req), dev))

    project = data.get("project", {})
    for req in project.get("dependencies", []) or []:
        if isinstance(req, str):
            add(req, False)
    for group, reqs in (project.get("optional-dependencies", {}) or {}).items():
        for req in reqs or []:
            if isinstance(req, str):
                add(req, group in ("dev", "test", "tests", "docs", "lint", "testing"))
    for reqs in (data.get("dependency-groups", {}) or {}).values():
        for req in reqs or []:
            if isinstance(req, str):
                add(req, True)
    poetry = data.get("tool", {}).get("poetry", {})
    sections = [(poetry.get("dependencies", {}), False), (poetry.get("dev-dependencies", {}), True)]
    for group in (poetry.get("group", {}) or {}).values():
        sections.append((group.get("dependencies", {}), True))
    for deps, dev in sections:
        for name, spec in (deps or {}).items():
            if name.lower() == "python":
                continue
            s = spec if isinstance(spec, str) else json.dumps(spec)
            out.append(Dependency("pypi", name, s, path, _line_of(text, name), dev))
    return out


def _setup_cfg(path: str, text: str) -> list[Dependency]:
    cp = configparser.ConfigParser()
    try:
        cp.read_string(text)
    except configparser.Error:
        return []
    out = []
    for section, key, dev in (("options", "install_requires", False),):
        if cp.has_option(section, key):
            for req in cp.get(section, key).splitlines():
                r = _requirement(req)
                if r:
                    out.append(Dependency("pypi", r[0], r[1], path, _line_of(text, req), dev))
    return out


def _setup_py(path: str, text: str) -> list[Dependency]:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return []
    out = []
    for n in ast.walk(tree):
        if not isinstance(n, ast.Call):
            continue
        for kw in n.keywords:
            if kw.arg not in ("install_requires", "setup_requires") or not isinstance(
                kw.value, ast.List | ast.Tuple
            ):
                continue
            for el in kw.value.elts:
                if isinstance(el, ast.Constant) and isinstance(el.value, str):
                    r = _requirement(el.value)
                    if r:
                        out.append(Dependency("pypi", r[0], r[1], path, el.lineno))
    return out


def _package_json(path: str, text: str) -> list[Dependency]:
    try:
        data = json.loads(text.lstrip("﻿"))
    except ValueError:
        return []
    if not isinstance(data, dict):
        return []
    out = []
    for field, dev in (
        ("dependencies", False),
        ("optionalDependencies", False),
        ("peerDependencies", False),
        ("devDependencies", True),
    ):
        deps = data.get(field)
        if not isinstance(deps, dict):
            continue
        for name, spec in deps.items():
            if not isinstance(name, str) or not _NPM_NAME.match(name):
                continue
            line = _line_of(text, f'"{name}"')
            out.append(Dependency("npm", name, str(spec), path, line, dev))
    return out


_SKIP = ("node_modules/", "site-packages/", ".venv/", "venv/")


def collect(texts: dict[str, str]) -> list[Dependency]:
    """Every dependency named in the repo's manifests, in path order."""
    out: list[Dependency] = []
    for path in sorted(texts):
        if any(s in f"/{path}" or path.startswith(s) for s in _SKIP):
            continue
        name = path.rsplit("/", 1)[-1].lower()
        text = texts[path]
        folder = path.rsplit("/", 1)[0].lower() if "/" in path else ""
        if name.endswith(".txt") and (
            name.startswith("requirements") or folder.endswith("requirements")
        ):
            dev = any(w in name for w in ("dev", "test", "doc", "lint", "ci"))
            out += _requirements_txt(path, text, dev)
        elif name == "pyproject.toml":
            out += _pyproject(path, text)
        elif name == "setup.cfg":
            out += _setup_cfg(path, text)
        elif name == "setup.py":
            out += _setup_py(path, text)
        elif name == "package.json":
            out += _package_json(path, text)
    # a monorepo's own packages depend on each other: those come from the repo, not a registry
    own = _own_names(texts)
    return [d for d in out if (d.ecosystem, normalize(d.ecosystem, d.name)) not in own]


def _own_names(texts: dict[str, str]) -> set[tuple[str, str]]:
    own: set[tuple[str, str]] = set()
    for path, text in texts.items():
        name = path.rsplit("/", 1)[-1].lower()
        try:
            if name == "package.json":
                data = json.loads(text.lstrip("\ufeff"))
                if isinstance(data, dict) and isinstance(data.get("name"), str):
                    own.add(("npm", normalize("npm", data["name"])))
            elif name == "pyproject.toml":
                data = tomllib.loads(text)
                n = data.get("project", {}).get("name") or (
                    data.get("tool", {}).get("poetry", {}).get("name")
                )
                if isinstance(n, str):
                    own.add(("pypi", normalize("pypi", n)))
        except (ValueError, tomllib.TOMLDecodeError):
            continue
    return own
