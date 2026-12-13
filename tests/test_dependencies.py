"""Dependencies: manifests, offline look-alikes and the online registry check (faked)."""

from datetime import UTC, datetime

from understanding import deps, registry
from understanding.rules.dependencies import look_alike


def test_manifests_are_read():
    texts = {
        "requirements.txt": "requests>=2.0  # http\n-e .\nnumpy[extra]==1.2; python_version>'3'\n",
        "requirements-dev.txt": "pytest\n",
        "pyproject.toml": '[project]\ndependencies = ["httpx>=0.27"]\n'
        '[project.optional-dependencies]\ntest = ["coverage"]\n',
        "setup.py": "from setuptools import setup\nsetup(install_requires=['click>=8'])\n",
        "web/package.json": '{"dependencies": {"express": "^4"}, "devDependencies": {"jest": "1"}}',
        "node_modules/x/package.json": '{"dependencies": {"evil": "1"}}',
    }
    got = {(d.ecosystem, d.name, d.dev) for d in deps.collect(texts)}
    assert got == {
        ("pypi", "requests", False),
        ("pypi", "numpy", False),
        ("pypi", "pytest", True),
        ("pypi", "httpx", False),
        ("pypi", "coverage", True),
        ("pypi", "click", False),
        ("npm", "express", False),
        ("npm", "jest", True),
    }


def test_look_alikes():
    assert look_alike("pypi", "reqeusts") == "requests"
    assert look_alike("pypi", "python-dateutils") == "python-dateutil"
    assert look_alike("npm", "expresss") == "express"
    assert look_alike("pypi", "requests") is None  # popular itself
    assert look_alike("npm", "@types/expres") is None  # DefinitelyTyped
    assert look_alike("pypi", "my-own-tool") is None


NOW = datetime(2026, 12, 11, tzinfo=UTC)


def _fake(registry_data: dict, mal: dict):
    def fetch(url: str, body):
        if url.startswith("https://api.osv.dev/"):
            import json

            qs = json.loads(body)["queries"]
            return {
                "results": [
                    {"vulns": [{"id": i} for i in mal.get(q["package"]["name"], [])]} for q in qs
                ]
            }
        name = url.rstrip("/").split("/")[-2 if "pypi.org" in url else -1].replace("%2F", "/")
        return registry_data.get(name)

    return fetch


def test_registry_findings(tmp_path):
    data = {
        "commit_sha": "c",
        "findings": [],
        "dependencies": [
            {"ecosystem": "pypi", "name": "reqeusts", "spec": "", "path": "r.txt", "line": 1},
            {"ecosystem": "pypi", "name": "internal-lib", "spec": "", "path": "r.txt", "line": 2},
            {
                "ecosystem": "npm",
                "name": "evil-pkg",
                "spec": "1",
                "path": "package.json",
                "line": 3,
            },
            {
                "ecosystem": "npm",
                "name": "fine-pkg",
                "spec": "1",
                "path": "package.json",
                "line": 4,
            },
            {"ecosystem": "npm", "name": "own", "spec": "file:../own", "path": "p.json", "line": 5},
        ],
    }
    reg = {
        "reqeusts": {"releases": {"0.1": [{"upload_time_iso_8601": "2026-12-01T00:00:00Z"}]}},
        "evil-pkg": {"time": {"created": "2020-01-01T00:00:00Z"}, "versions": {"1": {}}},
        "fine-pkg": {
            "time": {"created": "2019-01-01T00:00:00Z"},
            "dist-tags": {"latest": "1"},
            "versions": {"1": {"scripts": {"postinstall": "node build.js"}}},
        },
    }
    counts = registry.check(
        data, _fake(reg, {"evil-pkg": ["MAL-2025-1"]}), now=NOW, osv_root=tmp_path
    )
    msgs = {(f["severity"], f["message"].split("'")[1]) for f in data["findings"]}
    assert ("high", "reqeusts") in msgs  # new and one slip from requests
    assert ("medium", "internal-lib") in msgs  # missing: dependency confusion
    assert ("high", "evil-pkg") in msgs  # OSV MAL- advisory
    assert ("low", "fine-pkg") in msgs  # install script
    assert not any("own" == m for _, m in msgs)  # a local path is never looked up
    assert counts["malicious"] == 1 and counts["missing"] == 1
    assert data["dependencies"][2]["registry"]["malicious"] == ["MAL-2025-1"]
