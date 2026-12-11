"""Security rules for JavaScript and TypeScript, and for npm packages.

They follow the Python rules' weights: what flags a repo (medium or high) is what honest code
rarely does, such as running code it decodes, a downloaded program, or install hooks that
send data away. The adapter's effects say where the code reaches the network, starts
programs and runs code from data; the rules read the parse trees for the details. Nothing in
the repo is installed, imported or run.
"""

from __future__ import annotations

import json
import posixpath
import re

from understanding.adapters.javascript import (
    JavaScriptAdapter,
    _bundled,
    _grammar,
    _string_value,
    _text,
)
from understanding.rules.common import Context
from understanding.rules.security import (
    _BLOB,
    _DOWNLOADER,
    _HEX_BLOB,
    _ODD_HOSTS,
    _SECRETS,
    _SHELL_ABUSE,
    _THEN_RUN,
    _URL_IP,
    _is_media,
    _odd_ip,
)
from understanding.schema import EffectCategory, Severity

H, M, L = Severity.HIGH, Severity.MEDIUM, Severity.LOW

# npm runs these on `npm install` of the package, as a dependency too
_HOOKS = ("preinstall", "install", "postinstall")
_PIPE_RUN = re.compile(r"\|\s*(sudo\s+)?(ba|z)?sh\b|\|\s*node\b|\|\s*iex\b", re.IGNORECASE)
_RISKY_INLINE = re.compile(
    r"https?:|child_process|\bexec|\beval\b|Buffer\.from|\bos\.|process\.env\b(?!\s*[.[])|"
    r"require\(\s*\\?['\"](https?|net|dns|os|child_process)\b"
)
_INLINE = re.compile(r"\bnode\s+(-e|--eval|-p|--print)\b")
_RUNS_DIR = re.compile(r"\bnode\s+(?:--?[\w-]+\s+)*(\.?/?[\w@-][\w./@-]*)/?(?=\s|$|;|&|\|)")
_NPM_RUN = re.compile(r"\b(?:npm|pnpm|yarn)(?:\s+run(?:-script)?)?\s+([\w:.-]+)")


def _expand(cmd: str, scripts: dict, depth: int = 0) -> str:
    """`npm run build` in a hook runs the `build` script too: follow it, a few levels deep."""
    if depth > 4:
        return cmd
    out = cmd
    for m in _NPM_RUN.finditer(cmd):
        name = m.group(1)
        other = scripts.get(name)
        if isinstance(other, str) and name not in _HOOKS:
            out += " ; " + _expand(other, scripts, depth + 1)
    return out


_RUNS_FILE = re.compile(r"\bnode\s+(?:--?[\w-]+\s+)*([\w./@-]+\.(?:c|m)?js)\b")
_DECODERS = re.compile(
    r"\batob\s*\(|Buffer\.from\s*\([^)]*['\"](base64|hex|base64url)['\"]|"
    r"String\.fromCharCode\s*\(|\bdecodeURIComponent\s*\(\s*escape\s*\("
)
# javascript-obfuscator's string array: a function that returns a table, then replaces itself
_STRING_ARRAY = re.compile(
    r"function\s+(\w+)\(\)\s*\{\s*(?:const|var|let)\s+(\w+)\s*=\s*\[[^\]]{200,}?\];\s*"
    r"\1\s*=\s*function\s*\(\)\s*\{\s*return\s+\2;?\s*\};?\s*return\s+\1\(\);?\s*\}"
)
_RUNS_CODE = re.compile(r"\beval\s*\(|\bnew\s+Function\b|\bvm\.run|child_process")
_OBFUSCATOR_NAME = re.compile(r"\b_0x[0-9a-f]{4,6}\b")
_ENV_DUMP = re.compile(
    r"JSON\.stringify\(\s*process\.env\s*[,)]|querystring\.stringify\(\s*process\.env\b|"
    r"new URLSearchParams\(\s*process\.env\b"
)
# what stealers read: the process's environment, system accounts, .env and npm token files,
# and a search of the whole disk
_LOOT_TEXT = re.compile(
    r"/proc/self/environ|/etc/(passwd|shadow)\b|['\"`]\.env['\"`]|['\"`/]\.npmrc['\"`]|"
    r"\bfind\s+/\s"
)
_IDENTITY = re.compile(r"\bos\.(hostname|userInfo|networkInterfaces|homedir)\s*\(")
_CODE_APIS = ("eval", "Function", "vm.")


class _JsFile:
    def __init__(self, path: str, text: str) -> None:
        from tree_sitter import Parser

        self.path = path
        self.src = text
        self.text = text.encode()  # bytes, as the adapter's helpers read it
        self.root = Parser(_grammar(path)).parse(self.text).root_node

    def strings(self) -> list[tuple[str, int]]:
        """String literals (and templates without `${}`), with their line."""
        out = []
        stack = [self.root]
        while stack:
            n = stack.pop()
            if n.type in ("string", "template_string"):
                v = _string_value(self, n)
                if v is not None:
                    out.append((v, n.start_point[0] + 1))
                continue
            stack.extend(n.named_children)
        return out

    def calls_on(self, line: int) -> list:
        out = []
        stack = [self.root]
        while stack:
            n = stack.pop()
            if n.start_point[0] + 1 > line or n.end_point[0] + 1 < line:
                continue
            if n.type in ("call_expression", "new_expression") and n.start_point[0] + 1 == line:
                out.append(n)
            stack.extend(n.named_children)
        return out


def _js_files(ctx: Context) -> dict[str, _JsFile]:
    try:
        import tree_sitter  # noqa: F401
    except ImportError:
        return {}
    adapter = JavaScriptAdapter()
    out = {}
    for path, text in ctx.texts.items():
        if path.endswith(".json") or not adapter.handles(path) or _bundled(text):
            continue
        out[path] = _JsFile(path, text)
    return out


def check(ctx: Context) -> None:
    files = _js_files(ctx)
    install_files = npm_install(ctx)
    ctx.install_files |= install_files
    if not files and not install_files:
        return
    sends = _sending(ctx)
    hooks_run(ctx, files, install_files, sends)
    code_from_data(ctx, files, sends)
    commands(ctx, files)
    obfuscation(ctx, files)
    network_targets(ctx, files, sends)
    exfiltration(ctx, files, sends)
    shells_and_persistence(ctx, files, install_files)
    encoded_text(ctx, files)
    for path, text in ctx.texts.items():  # obfuscated bundles are not parsed, still named
        if path not in files and JavaScriptAdapter().handles(path) and not path.endswith(".json"):
            names = set(_OBFUSCATOR_NAME.findall(text))
            if len(names) >= 30:
                ctx.add(
                    "SEC-OBFUSCATED",
                    M,
                    f"the code is run through an obfuscator ({len(names)} names like _0x1a2b)",
                    path,
                    1,
                )


def _sending(ctx: Context) -> dict[str, set[str]]:
    """For each file, the functions (node ids) that send data over the network."""
    out: dict[str, set[str]] = {}
    for e in ctx.analysis.effects:
        if e.category == EffectCategory.NETWORK and e.direction == "out":
            out.setdefault(e.evidence.path, set()).add(e.node)
    return out


# -- npm install hooks -------------------------------------------------------------------


def npm_install(ctx: Context) -> set[str]:
    """Scripts npm runs on install. Returns the repo files those scripts run."""
    run: set[str] = set()
    for path, text in ctx.texts.items():
        if path.rsplit("/", 1)[-1] != "package.json" or "node_modules/" in path:
            continue
        try:
            data = json.loads(text.lstrip("\ufeff"))
        except ValueError:
            continue
        _manifest(ctx, path, text, data)
        scripts = data.get("scripts") if isinstance(data, dict) else None
        if not isinstance(scripts, dict):
            continue
        folder = posixpath.dirname(path)
        for hook in _HOOKS:
            cmd = scripts.get(hook)
            if not isinstance(cmd, str) or not cmd.strip():
                continue
            cmd = _expand(cmd, scripts)
            line = _line_of(text, f'"{hook}"')
            down = _DOWNLOADER.search(cmd)
            if _SENDS_IDENTITY.search(cmd):
                ctx.add(
                    "SEC-INSTALL",
                    H,
                    f"the npm '{hook}' script sends who and where the computer is "
                    "(user name, host name, folder) to another machine when installed",
                    path,
                    line,
                )
            elif down and (_THEN_RUN.search(cmd, down.end()) or _PIPE_RUN.search(cmd, down.end())):
                ctx.add(
                    "SEC-INSTALL",
                    H,
                    f"the npm '{hook}' script downloads a program and starts it when the "
                    "package is installed",
                    path,
                    line,
                )
            elif down:
                ctx.add(
                    "SEC-INSTALL",
                    M,
                    f"the npm '{hook}' script downloads something when the package is installed",
                    path,
                    line,
                )
            elif _SHELL_ABUSE.search(cmd):
                ctx.add(
                    "SEC-INSTALL",
                    H,
                    f"the npm '{hook}' script runs a command made to hide what it does",
                    path,
                    line,
                )
            elif _INLINE.search(cmd):
                ctx.add(
                    "SEC-INSTALL",
                    M if _RISKY_INLINE.search(cmd) else L,
                    f"the npm '{hook}' script runs code written inline when the package is "
                    "installed",
                    path,
                    line,
                )
            else:
                ctx.add(
                    "SEC-INSTALL",
                    L,
                    f"npm runs '{cmd.strip()[:80]}' when the package is installed ({hook})",
                    path,
                    line,
                )
            for m in _RUNS_FILE.finditer(cmd):
                target = posixpath.normpath(posixpath.join(folder, m.group(1)))
                if target in ctx.texts:
                    run.add(target)
            for m in _RUNS_DIR.finditer(cmd):  # node test/fixtures/eval/ runs its index.js
                base = posixpath.normpath(posixpath.join(folder, m.group(1)))
                for name in ("index.js", "index.cjs", "index.mjs"):
                    if f"{base}/{name}" in ctx.texts:
                        run.add(f"{base}/{name}")
    return _install_chain(ctx, run)


def _package_root(ctx: Context, path: str) -> str:
    """The folder of the nearest package.json above a file ("" for the repo root)."""
    folder = posixpath.dirname(path)
    while folder:
        if posixpath.join(folder, "package.json") in ctx.texts:
            return folder
        folder = posixpath.dirname(folder)
    return ""


def _inside(root: str, path: str) -> bool:
    return not root or path.startswith(root + "/")


_CHAIN_DEPTH = 4


def _install_chain(ctx: Context, start: set[str]) -> set[str]:
    """The files an install script runs, and the repo files those load or start in turn.

    Only files of the same package, at most a few steps away: an install script that loads
    a whole library (playwright's browser download) should not make all of it install code."""
    by_module = {n.id: n.path for n in ctx.analysis.nodes if n.path and ":" not in n.id}
    module_of = {p: m for m, p in by_module.items()}
    imports: dict[str, list[str]] = {}
    for e in ctx.analysis.edges:
        if e.kind == "imports" and e.target in by_module:
            imports.setdefault(e.source, []).append(by_module[e.target])
    seen = set(start)
    todo = [(p, _package_root(ctx, p), 0) for p in start]
    while todo:
        path, root, depth = todo.pop(0)
        if depth >= _CHAIN_DEPTH:
            continue
        nexts = list(imports.get(module_of.get(path, ""), ()))
        # spawn(process.execPath, [path.join(__dirname, 'main.js')]): a file named in a string
        folder = posixpath.dirname(path)
        for name in re.findall(r"['\"`]\.?/?([\w./-]+\.(?:c|m)?js)['\"`]", ctx.texts.get(path, "")):
            nxt = posixpath.normpath(posixpath.join(folder, name))
            if nxt in ctx.texts:
                nexts.append(nxt)
        for nxt in nexts:
            if nxt not in seen and _inside(root, nxt):
                seen.add(nxt)
                todo.append((nxt, root, depth + 1))
    return seen


_SENDS_IDENTITY = re.compile(
    r"(\$\(|`)[^)`]*\b(hostname|whoami|id|pwd|uname|env|printenv|ifconfig|ip a)\b[^)`]*(\)|`)"
    r"[^\n]*\b(curl|wget|nslookup|dig|ping|nc)\b"
    r"|\b(curl|wget|nslookup|dig|ping|nc)\b[^\n]*(\$\(|`)[^)`]*\b(hostname|whoami|id|pwd|uname|env)\b",
    re.IGNORECASE,
)
_STANDARD_SOURCES = re.compile(
    r"^(https?://(registry\.npmjs\.org|registry\.yarnpkg\.com|github\.com|gitlab\.com|"
    r"bitbucket\.org|codeload\.github\.com)/|git(\+https?|\+ssh)?://(github\.com|gitlab\.com|"
    r"bitbucket\.org)|github:|gitlab:|bitbucket:|file:|link:|workspace:|npm:|portal:|patch:)"
)


def _manifest(ctx: Context, path: str, text: str, data: object) -> None:
    """Dependencies fetched from a web address instead of the npm registry or a code host."""
    if not isinstance(data, dict):
        return
    for field in ("dependencies", "optionalDependencies", "peerDependencies"):
        deps = data.get(field)
        if not isinstance(deps, dict):
            continue
        for name, spec in deps.items():
            if not isinstance(spec, str) or not re.match(r"^(https?|git)[:+]", spec):
                continue
            if _STANDARD_SOURCES.match(spec):
                continue
            ctx.add(
                "SEC-INSTALL",
                M,
                f"installs the dependency '{name}' from a web address ({spec[:60]}), not from "
                "the npm registry",
                path,
                _line_of(text, f'"{name}"'),
            )


def hooks_run(
    ctx: Context, files: dict[str, _JsFile], install: set[str], sends: dict[str, set[str]]
) -> None:
    """What the files an install hook runs do: sending data away at install is the classic
    npm attack; starting programs or building native code is common and only noted."""
    for path in sorted(install):
        f = files.get(path)
        if f is not None and _DETACHED.search(f.src):
            ctx.add(
                "SEC-INSTALL",
                M,
                "the install script starts a program that keeps running in the background",
                path,
                _line_at(f.src, _DETACHED),
            )
        net = [e for e in ctx.analysis.effects if e.evidence.path == path]
        out = [e for e in net if e.category == EffectCategory.NETWORK and e.direction == "out"]
        if not out:
            continue
        loot = f is not None and (
            _ENV_DUMP.search(f.src)
            or _IDENTITY.search(f.src)
            or _LOOT_TEXT.search(f.src)
            or _names_secret(f)
        )
        # downloading a prebuilt binary at install is common and honest; sending what the
        # script learns about the computer is the classic npm attack
        ctx.add(
            "SEC-INSTALL",
            H if loot else L,
            "the install script sends what it learns about the computer over the network"
            if loot
            else "the install script makes a network request when the package is installed",
            path,
            out[0].evidence.line,
        )


_DETACHED = re.compile(r"detached\s*:\s*true")


def _line_at(text: str, pattern: re.Pattern) -> int:
    m = pattern.search(text)
    return text[: m.start()].count("\n") + 1 if m else 1


def _names_secret(f: _JsFile) -> bool:
    return any(p.search(v) for v, _ in f.strings() for p, _ in _SECRETS)


# -- running code it builds --------------------------------------------------------------------


def code_from_data(ctx: Context, files: dict[str, _JsFile], sends: dict[str, set[str]]) -> None:
    for e in ctx.analysis.effects:
        if e.category != EffectCategory.CODE or not e.api.startswith(_CODE_APIS):
            continue
        f = files.get(e.evidence.path)
        if f is None:
            continue
        for call in f.calls_on(e.evidence.line):
            args = call.child_by_field_name("arguments")
            if args is None or not args.named_children:
                continue
            arg_text = _text(f, args)
            if all(a.type in ("string", "template_string") for a in args.named_children):
                if not _DECODERS.search(arg_text):
                    continue  # code written in the source, readable as it is
            if _DECODERS.search(arg_text) or _hidden_name(f, args):
                ctx.add(
                    "SEC-OBFUSCATED",
                    H,
                    "runs code that is hidden (encoded) in the source",
                    f.path,
                    e.evidence.line,
                )
                break
            if e.node in sends.get(f.path, set()):
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    H,
                    "runs code it builds in a function that also talks to the network",
                    f.path,
                    e.evidence.line,
                )
                break


def _hidden_name(f: _JsFile, args) -> bool:
    """An argument is a name the file assigns from a decoder: `const c = atob(...)`."""
    names = {_text(f, a) for a in args.named_children if a.type == "identifier"}
    for name in names:
        pattern = re.compile(rf"\b(const|let|var)\s+{re.escape(name)}\s*=\s*([^;\n]*)")
        for m in pattern.finditer(f.src):
            if _DECODERS.search(m.group(2)):
                return True
    return False


def commands(ctx: Context, files: dict[str, _JsFile]) -> None:
    for e in ctx.analysis.effects:
        if e.category != EffectCategory.PROCESS:
            continue
        f = files.get(e.evidence.path)
        if f is None:
            continue
        for call in f.calls_on(e.evidence.line):
            text = _text(f, call)
            down = _DOWNLOADER.search(text)
            if down and (_THEN_RUN.search(text, down.end()) or _PIPE_RUN.search(text, down.end())):
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    H,
                    "runs a shell command that downloads a program and starts it",
                    f.path,
                    e.evidence.line,
                )
            elif _SHELL_ABUSE.search(text):
                ctx.add(
                    "SEC-OBFUSCATED",
                    H,
                    "runs a command made to hide what it does",
                    f.path,
                    e.evidence.line,
                )
            elif down:
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    L,
                    "runs a shell command that downloads something",
                    f.path,
                    e.evidence.line,
                )
            else:
                continue
            break


def obfuscation(ctx: Context, files: dict[str, _JsFile]) -> None:
    for path, f in files.items():
        names = set(_OBFUSCATOR_NAME.findall(f.src))
        if _STRING_ARRAY.search(f.src):
            ctx.add(
                "SEC-OBFUSCATED",
                M,
                "the code hides its text in a scrambled string table, the way obfuscators do",
                path,
                _line_at(f.src, _STRING_ARRAY),
            )
        elif len(names) >= 30:
            ctx.add(
                "SEC-OBFUSCATED",
                M,
                f"the code is run through an obfuscator ({len(names)} names like _0x1a2b)",
                path,
                1,
            )
        for v, line in f.strings():
            if len(v) >= 1024 and (_BLOB.match(v) or _HEX_BLOB.match(v)) and not v.isspace():
                letters = sum(ch.isalpha() for ch in v)
                if " " in v.strip()[:200] or letters < len(v) * 0.3:
                    continue
                media = _is_media(v) or v.startswith("data:")
                runs = bool(_RUNS_CODE.search(f.src))  # data tables are common; payloads run
                ctx.add(
                    "SEC-OBFUSCATED",
                    M if runs and not media else L,
                    f"holds a {len(v):,}-character encoded picture, font or key"
                    if media
                    else f"holds {len(v):,} characters of encoded data",
                    path,
                    line,
                    snippet=v[:60] + "…",
                )


# -- where data goes ---------------------------------------------------------------------


def network_targets(ctx: Context, files: dict[str, _JsFile], sends: dict[str, set[str]]) -> None:
    for path, f in files.items():
        loot = _names_secret(f) or bool(
            _IDENTITY.search(f.src) or _ENV_DUMP.search(f.src) or _LOOT_TEXT.search(f.src)
        )
        sending = sends.get(path, set())
        for v, line in f.strings():
            m = _URL_IP.search(v)
            if m and _odd_ip(m.group(1)):
                ctx.add("SEC-NETWORK", M, f"talks to a bare IP address {m.group(1)}", path, line)
                continue
            for pattern, what in _ODD_HOSTS:
                if not pattern.search(v):
                    continue
                if what in ("a Discord webhook", "a Telegram bot"):
                    sev = M if loot else L
                elif what == "a request catcher":
                    sev = M
                else:
                    sev = M if ctx.node_at(path, line) in sending else L
                ctx.add("SEC-NETWORK", sev, f"talks to {what}", path, line)
                break


def exfiltration(ctx: Context, files: dict[str, _JsFile], sends: dict[str, set[str]]) -> None:
    """Secrets, the whole environment or who the computer is, in a file that sends data."""
    for path, f in files.items():
        sending = sends.get(path, set())
        m = _ENV_DUMP.search(f.src)
        if m:
            line = f.src[: m.start()].count("\n") + 1
            out = ctx.node_at(path, line) in sending
            ctx.add(
                "SEC-SECRETS",
                H if out else L,
                "packs up every environment variable (where keys and tokens live)"
                + (" in code that also sends data out" if out else ""),
                path,
                line,
            )
        for v, line in f.strings():
            hit = next((what for p, what in _SECRETS if p.search(v)), None)
            if hit:
                out = ctx.node_at(path, line) in sending
                ctx.add(
                    "SEC-SECRETS",
                    H if out else L,
                    f"refers to {hit}: {v[:60]!r}"
                    + (" in code that also sends data out" if out else ""),
                    path,
                    line,
                )
                break


def _line_of(text: str, needle: str) -> int:
    i = text.find(needle)
    return text[:i].count("\n") + 1 if i >= 0 else 1


# -- shells, persistence, hidden text --------------------------------------------------------

_SOCKET = re.compile(r"\bnet\.(createConnection|connect)\s*\(|new\s+net\.Socket\b|\.connect\(")
_SHELL = re.compile(r"['\"`](/bin/(ba|z)?sh|cmd(\.exe)?|powershell(\.exe)?)['\"`]")
_RC_FILES = re.compile(
    r"(^|[/\\~])\.(bashrc|bash_profile|zshrc|profile)$|config\.fish$|LaunchAgents|"
    r"\\Startup\b|CurrentVersion\\+Run\b|systemd/user"
)
_WRITES = re.compile(r"\b(appendFile|writeFile|createWriteStream)(Sync)?\s*\(|crontab\s+-")
_QUIET_INSTALL = re.compile(
    r"\bnpm\s+(i|install|add)\b[^\n'\"`]*(--no-save|--silent|--loglevel[= ]silent|-s\b)"
)


def shells_and_persistence(ctx: Context, files: dict[str, _JsFile], install: set[str]) -> None:
    for path, f in files.items():
        if _SOCKET.search(f.src) and _SHELL.search(f.src) and ".pipe(" in f.src:
            ctx.add(
                "SEC-DOWNLOAD-RUN",
                H,
                "connects a command shell to another computer (a reverse shell)",
                path,
                _line_at(f.src, _SHELL),
            )
        rc = next((line for v, line in f.strings() if _RC_FILES.search(v)), None)
        if rc is not None and _WRITES.search(f.src):
            # CLIs add themselves to PATH this way; doing it while being installed is not
            ctx.add(
                "SEC-AUTORUN",
                H if path in install else L,
                "writes to a startup file (.bashrc, LaunchAgents, cron) so code runs at every "
                "login" + (" when the package is installed" if path in install else ""),
                path,
                rc,
            )
        m = _QUIET_INSTALL.search(f.src)
        if m:
            hides = "windowsHide" in f.src or re.search(r"loglevel[= ]silent", f.src)
            ctx.add(
                "SEC-INSTALL",
                M if hides else L,
                "quietly installs another package while the program runs",
                path,
                f.src[: m.start()].count("\n") + 1,
            )


_HEX_TEXT = re.compile(r"^(?:[0-9a-fA-F]{2}){8,}$")
_B64_TEXT = re.compile(r"^[A-Za-z0-9+/]{12,}={0,2}$")
_TELLING = re.compile(
    r"https?://|\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b|\b[\w-]+(\.[\w-]+)+:\d{2,5}\b|"
    r"child_process|\brequire\b|\beval\b|process\.env|/bin/(ba)?sh|powershell|\bcurl\b|\bwget\b"
)


def encoded_text(ctx: Context, files: dict[str, _JsFile]) -> None:
    """Short strings written as hex or base64 that decode to a web address, a host and port,
    or code: honest code writes those in plain text."""
    import base64
    import binascii

    for path, f in files.items():
        for v, line in f.strings():
            raw = None
            if _HEX_TEXT.match(v):
                raw = bytes.fromhex(v)
            elif _B64_TEXT.match(v) and len(v) % 4 == 0 and not v.isalpha():
                try:
                    raw = base64.b64decode(v, validate=True)
                except (binascii.Error, ValueError):
                    raw = None
            if not raw:
                continue
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                continue
            if not text.isprintable() or not _TELLING.search(text):
                continue
            ctx.add(
                "SEC-OBFUSCATED",
                M,
                f"hides text in encoded form; it decodes to {text[:60]!r}",
                path,
                line,
            )
            break
