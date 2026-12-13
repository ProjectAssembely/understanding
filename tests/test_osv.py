"""OSV: versions, advisory ranges, the live check with its cache, and the offline copy."""

import io
import json
import zipfile

from understanding import deps, osv, registry

ADV = {
    "id": "GHSA-x84v-xcm2-53pg",
    "aliases": ["CVE-2018-18074", "PYSEC-2018-28"],
    "summary": "Insufficiently protected credentials",
    "modified": "2024-01-01T00:00:00Z",
    "database_specific": {"severity": "HIGH"},
    "affected": [
        {
            "package": {"name": "requests", "ecosystem": "PyPI"},
            "ranges": [{"type": "ECOSYSTEM", "events": [{"introduced": "0"}, {"fixed": "2.20.0"}]}],
        }
    ],
}
PYSEC = {**ADV, "id": "PYSEC-2018-28", "aliases": ["CVE-2018-18074", "GHSA-x84v-xcm2-53pg"]}
PYSEC.pop("database_specific")
MAL = {
    "id": "MAL-2025-9",
    "summary": "Malicious code in evil-pkg",
    "affected": [
        {
            "package": {"name": "evil-pkg", "ecosystem": "npm"},
            "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}]}],
        }
    ],
}


def test_versions_sort_like_their_ecosystems():
    k = lambda v: osv.version_key("pypi", v)  # noqa: E731
    assert k("1.0.dev1") < k("1.0a1") < k("1.0rc1") < k("1.0") == k("1.0.0") < k("1.0.post1")
    assert k("2.19.0") < k("2.20.0") < k("10.0")
    n = lambda v: osv.version_key("npm", v)  # noqa: E731
    assert n("1.0.0-alpha") < n("1.0.0-alpha.1") < n("1.0.0-beta") < n("1.0.0") < n("1.0.1")


def test_ranges():
    e = osv.compact(ADV, "pypi")["requests"]
    assert osv.affects(e, "pypi", "2.19.0")
    assert not osv.affects(e, "pypi", "2.20.0")
    last = {"ranges": [[{"introduced": "1.0"}, {"last_affected": "1.4"}]], "versions": []}
    assert osv.affects(last, "pypi", "1.4") and not osv.affects(last, "pypi", "1.4.1")
    assert not osv.affects(last, "pypi", "0.9")


def test_first_safe_release():
    e = osv.compact(ADV, "pypi")["requests"]
    later = {"ranges": [[{"introduced": "2.20.0"}, {"fixed": "2.31.0"}]], "fixed": ["2.31.0"]}
    assert osv.first_safe("pypi", "2.19.0", [e]) == "2.20.0"
    assert osv.first_safe("pypi", "2.19.0", [e, later]) == "2.31.0"
    assert osv.first_safe("pypi", "2.19.0", [{"ranges": [[{"introduced": "0"}]]}]) == ""


def test_duplicates_fold_into_the_record_with_a_severity():
    rows = [osv.compact(PYSEC, "pypi")["requests"], osv.compact(ADV, "pypi")["requests"]]
    merged = osv._merge(rows)
    assert [r["id"] for r in merged] == ["GHSA-x84v-xcm2-53pg"]
    assert merged[0]["severity"] == "high" and merged[0]["fixed"] == ["2.20.0"]


def _export(advisories: list[dict]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for a in advisories:
            z.writestr(f"{a['id']}.json", json.dumps(a))
    return buf.getvalue()


def test_live_check_is_batched_and_cached(tmp_path):
    calls = []

    def fetch(url, body):
        calls.append(url)
        if url == osv.API:
            qs = json.loads(body)["queries"]
            assert len(qs) == 3  # one request for every package
            out = []
            for q in qs:
                name = q["package"]["name"]
                if name == "requests" and q.get("version") == "2.19.0":
                    out.append({"vulns": [{"id": ADV["id"], "modified": ADV["modified"]}]})
                elif name == "evil-pkg":
                    out.append({"vulns": [{"id": "MAL-2025-9"}]})
                else:
                    out.append({})
            return json.dumps({"results": out}).encode()
        vid = url.rsplit("/", 1)[1][:-5]
        return json.dumps({ADV["id"]: ADV, "MAL-2025-9": MAL}[vid]).encode()

    pkgs = [("pypi", "requests", "2.19.0"), ("npm", "evil-pkg", ""), ("pypi", "flask", "")]
    got, source = osv.check(pkgs, fetch, tmp_path)
    assert source == "live"
    assert [r["id"] for r in got[pkgs[0]]] == [ADV["id"]]
    assert [r["id"] for r in got[pkgs[1]]] == ["MAL-2025-9"]
    assert got[pkgs[2]] == []
    n = len(calls)
    again, _ = osv.check(pkgs, fetch, tmp_path)
    assert len(calls) == n  # answered from the day's cache: nothing sent
    assert again[pkgs[0]][0]["id"] == ADV["id"]


def test_offline_copy_answers_when_the_api_is_blocked(tmp_path):
    def fetch(url, body):
        if url == osv.API:
            raise OSError("403 Forbidden")
        if url.endswith("modified_id.csv"):
            return b"2026-12-01T00:00:00Z,MAL-2025-9\n2024-01-01T00:00:00Z,GHSA-x84v-xcm2-53pg\n"
        if url.endswith("all.zip"):
            return _export([ADV, PYSEC, MAL])
        raise AssertionError(url)

    pkgs = [("pypi", "requests", "2.19.0"), ("pypi", "requests", "2.31.0")]
    assert osv.check(pkgs, fetch, tmp_path) == ({}, "")  # no copy yet: says so, finds nothing
    for eco in ("pypi", "npm"):
        osv.Mirror(eco, tmp_path).sync(fetch, progress=lambda s: None)
    got, source = osv.check(pkgs + [("npm", "evil-pkg", "")], fetch, tmp_path)
    assert source == "offline copy"
    assert [r["id"] for r in got[pkgs[0]]] == [ADV["id"]]
    assert got[pkgs[1]] == []  # fixed in 2.20.0
    assert [r["id"] for r in got[("npm", "evil-pkg", "")]] == ["MAL-2025-9"]


def test_sync_fetches_only_what_changed(tmp_path):
    later = {**ADV, "withdrawn": "2026-12-02T00:00:00Z"}
    stamp = ["2024-01-01T00:00:00Z"]

    def fetch(url, body):
        if url.endswith("modified_id.csv"):
            return f"{stamp[0]},GHSA-x84v-xcm2-53pg\n".encode()
        if url.endswith("all.zip"):
            return _export([ADV])
        if url.endswith("GHSA-x84v-xcm2-53pg.json"):
            return json.dumps(later).encode()
        raise AssertionError(url)

    m = osv.Mirror("pypi", tmp_path)
    assert m.sync(fetch, progress=lambda s: None)["how"] == "downloaded"
    assert osv.Mirror("pypi", tmp_path).lookup("requests")
    stamp[0] = "2026-12-02T00:00:00Z"
    m = osv.Mirror("pypi", tmp_path)
    assert m.sync(fetch, progress=lambda s: None)["how"] == "updated"
    assert osv.Mirror("pypi", tmp_path).lookup("requests") == []  # withdrawn


def test_versions_come_from_pins_and_lockfiles():
    texts = {
        "requirements.txt": "requests==2.19.0\nflask>=1\nclick==8.*\n",
        "poetry.lock": '[[package]]\nname = "Flask"\nversion = "0.12"\n',
        "web/package.json": '{"dependencies": {"lodash": "^4.17.0", "left-pad": "1.3.0"}}',
        "web/package-lock.json": json.dumps(
            {"packages": {"": {}, "node_modules/lodash": {"version": "4.17.4"}}}
        ),
    }
    got = {d.name: d.version for d in deps.collect(texts)}
    assert got == {
        "requests": "2.19.0",
        "flask": "0.12",
        "click": "",
        "lodash": "4.17.4",
        "left-pad": "1.3.0",
    }


def test_registry_reports_a_vulnerable_version(tmp_path):
    data = {
        "commit_sha": "c",
        "findings": [],
        "dependencies": [
            {
                "ecosystem": "pypi",
                "name": "requests",
                "spec": "==2.19.0",
                "version": "2.19.0",
                "path": "requirements.txt",
                "line": 1,
            }
        ],
    }

    def fetch(url, body):
        if url.startswith("https://api.osv.dev/"):
            return {"results": [{"vulns": [{"id": ADV["id"]}]}]}
        if url.startswith(osv.EXPORT):
            return ADV
        return {"releases": {"2.19.0": [{"upload_time_iso_8601": "2018-06-14T00:00:00Z"}]}}

    counts = registry.check(data, fetch, osv_root=tmp_path)
    assert counts["vulnerable"] == 1 and counts["osv"] == "live"
    (f,) = data["findings"]
    assert f["severity"] == "high"
    assert "requests' 2.19.0" in f["message"] and "CVE-2018-18074" in f["message"]
    assert "2.20.0 fixes it" in f["message"]
    assert data["dependencies"][0]["registry"]["vulnerabilities"][0]["id"] == ADV["id"]
