"""The packages a repo asks to install, read from its manifests (never by running anything).

Python: requirements*.txt (and requirements/*.txt), pyproject.toml (PEP 621 and Poetry),
setup.cfg and the literal ``install_requires`` of setup.py. npm: package.json.

Each dependency's exact version is filled in where the repo says it: an exact pin in the
manifest (``==1.2.3``, npm ``1.2.3``), or else a lockfile next to it (package-lock.json,
poetry.lock, uv.lock, Pipfile.lock). Known vulnerabilities are looked up for that version.
"""

from __future__ import annotations

import ast
import configparser
import json
import re
import tomllib
from dataclasses import dataclass, replace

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
    version: str = ""  # the exact version installed, where a pin or a lockfile says it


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
    out = [d for d in out if (d.ecosystem, normalize(d.ecosystem, d.name)) not in own]
    locks = _locks(texts)
    return [replace(d, version=pinned(d.ecosystem, d.spec) or _locked(d, locks)) for d in out]


_PY_PIN = re.compile(r"^===?\s*v?([0-9][0-9A-Za-z.!+_-]*)$")
_NPM_PIN = re.compile(r"^=?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$")


def pinned(ecosystem: str, spec: str) -> str:
    """The exact version a spec pins, or "" for a range (or a wildcard such as ``==1.*``)."""
    spec = spec.strip()
    if ecosystem == "pypi":
        m = _PY_PIN.match(spec) or (
            re.match(r"^([0-9][0-9A-Za-z.!+_-]*)$", spec) if spec[:1].isdigit() else None
        )
        return m.group(1) if m and "*" not in m.group(1) else ""
    m = _NPM_PIN.match(spec)
    return m.group(1) if m else ""


Locks = dict[str, dict[tuple[str, str], str]]  # lockfile folder -> (ecosystem, name) -> version


def _locks(texts: dict[str, str]) -> Locks:
    """Exact versions from every lockfile in the repo, by the folder it sits in."""
    out: Locks = {}
    for path, text in texts.items():
        if any(s in f"/{path}" or path.startswith(s) for s in _SKIP):
            continue
        name = path.rsplit("/", 1)[-1].lower()
        folder = path.rsplit("/", 1)[0] if "/" in path else ""
        got: dict[tuple[str, str], str] = {}
        try:
            if name == "package-lock.json" or name == "npm-shrinkwrap.json":
                data = json.loads(text.lstrip("\ufeff"))
                for key, info in (data.get("packages") or {}).items():
                    # only the packages the project itself installs at the top level
                    if key.count("node_modules/") == 1 and isinstance(info, dict):
                        n = key.split("node_modules/", 1)[1]
                        if isinstance(info.get("version"), str):
                            got[("npm", normalize("npm", n))] = info["version"]
                for n, info in (data.get("dependencies") or {}).items():  # lockfile v1
                    if isinstance(info, dict) and isinstance(info.get("version"), str):
                        got.setdefault(("npm", normalize("npm", n)), info["version"])
            elif name in ("poetry.lock", "uv.lock"):
                for pkg in tomllib.loads(text).get("package", []) or []:
                    if isinstance(pkg.get("name"), str) and isinstance(pkg.get("version"), str):
                        got[("pypi", normalize("pypi", pkg["name"]))] = pkg["version"]
            elif name == "pipfile.lock":
                data = json.loads(text)
                for section in ("default", "develop"):
                    for n, info in (data.get(section) or {}).items():
                        v = pinned("pypi", str((info or {}).get("version", "")))
                        if v:
                            got.setdefault(("pypi", normalize("pypi", n)), v)
            else:
                continue
        except (ValueError, AttributeError, tomllib.TOMLDecodeError):
            continue
        out.setdefault(folder, {}).update(got)
    return out


def _locked(d: Dependency, locks: Locks) -> str:
    """The version a lockfile gives this dependency: the one nearest its manifest wins."""
    key = (d.ecosystem, normalize(d.ecosystem, d.name))
    folder = d.path.rsplit("/", 1)[0] if "/" in d.path else ""
    while True:
        v = locks.get(folder, {}).get(key)
        if v:
            return v
        if not folder:
            return ""
        folder = folder.rsplit("/", 1)[0] if "/" in folder else ""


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
