"""Security rules: code that is suspicious or malicious. Findings are painted red on the map.

Each rule reads the parsed facts and the files, never runs anything, and reports evidence: the
file, the line and the code itself. The rules look for what malicious packages do (run code at
install time, download and run programs, read secrets, hide their code, call home to odd
places), so a match is a reason to read the code, not proof of intent.
"""

from __future__ import annotations

import ast
import base64
import binascii
import io
import ipaddress
import re
import tokenize
import tomllib

from understanding.rules.common import DOC_EXTS, Context, call_name, strings
from understanding.schema import EffectCategory, Severity

H, M, L = Severity.HIGH, Severity.MEDIUM, Severity.LOW

# -- install-time code ------------------------------------------------------------------------

# network at install time is rare in honest packages; compilers and version files are common
_INSTALL_SEVERITY = {
    EffectCategory.NETWORK: H,
    EffectCategory.PROCESS: L,
    EffectCategory.CODE: L,
}
_INSTALL_COMMANDS = {"install", "develop", "egg_info", "bdist_egg", "sdist", "build_py"}
_KNOWN_BACKENDS = {
    "setuptools.build_meta",
    "setuptools.build_meta:__legacy__",
    "poetry.core.masonry.api",
    "poetry.masonry.api",
    "hatchling.build",
    "flit_core.buildapi",
    "flit.buildapi",
    "pdm.backend",
    "pdm.pep517.api",
    "maturin",
    "scikit_build_core.build",
    "mesonpy",
    "sipbuild.api",
    "whey",
    "uv_build",
    "jupyter_packaging.build_api",
    "enscons.api",
    "pbr.build",
}


def _packaging(ctx: Context, path: str) -> bool:
    """A setup.py that pip would run: one at the top of the repo or of a package archive, or
    one that calls setup(). Other files called setup.py deeper in a repo (an app's first-run
    setup script) are left out."""
    if path.rsplit("/", 1)[-1] != "setup.py":
        return False
    f = ctx.py.get(path)
    if f is None or path.count("/") <= 1:
        return True  # at the top of the repo or of a package archive, or unreadable
    if any(isinstance(n, ast.FunctionDef) and n.name == "setup" for n in f.tree.body):
        return False  # its own setup(): a first-run script, not packaging
    return any(
        isinstance(n, ast.Call) and call_name(n.func).rsplit(".", 1)[-1] == "setup"
        for n in ast.walk(f.tree)
    )


def install_time(ctx: Context) -> None:
    for e in ctx.analysis.effects:
        path = e.evidence.path
        if not _packaging(ctx, path):
            continue
        sev = _INSTALL_SEVERITY.get(e.category)
        if e.category == EffectCategory.FS and e.direction == "out":
            sev = L
        if sev:
            ctx.add(
                "SEC-INSTALL",
                sev,
                f"setup.py {e.detail.split(':')[0]} when the package is installed",
                path,
                e.evidence.line,
            )
    for path, f in ctx.py.items():
        if not _packaging(ctx, path):
            continue
        for node in ast.walk(f.tree):
            if not isinstance(node, ast.ClassDef):
                continue
            bases = {call_name(b).rsplit(".", 1)[-1] for b in node.bases}
            runs = any(isinstance(s, ast.FunctionDef) and s.name == "run" for s in node.body)
            if runs and bases & _INSTALL_COMMANDS:
                ctx.add(
                    "SEC-INSTALL",
                    M,
                    f"setup.py replaces the '{sorted(bases & _INSTALL_COMMANDS)[0]}' step with "
                    "its own code, which runs when the package is installed",
                    path,
                    node.lineno,
                )
    for path, text in ctx.texts.items():
        if path.rsplit("/", 1)[-1] != "pyproject.toml":
            continue
        try:
            data = tomllib.loads(text)
        except tomllib.TOMLDecodeError:
            continue
        system = data.get("build-system") or {}
        backend = system.get("build-backend")
        line = _line_of(text, "build-backend")
        if system.get("backend-path"):
            ctx.add(
                "SEC-INSTALL",
                L,
                "the package is built with code from this repository (backend-path), "
                "which runs when it is installed",
                path,
                _line_of(text, "backend-path"),
            )
        elif isinstance(backend, str) and backend not in _KNOWN_BACKENDS:
            ctx.add(
                "SEC-INSTALL", M, f"unusual build backend {backend!r} runs at install", path, line
            )


def _line_of(text: str, needle: str) -> int:
    for i, line in enumerate(text.splitlines(), 1):
        if needle in line:
            return i
    return 1


# -- download and run -------------------------------------------------------------------------

_PIPE_TO_SHELL = re.compile(
    r"\b(curl|wget|fetch)\b[^\n|;]*\|\s*(sudo\s+)?(ba|z|da)?sh\b"
    r"|\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(iex|Invoke-Expression)\b"
    r"|\bpowershell(\.exe)?\b[^\n]*\s-e(nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{40,}",
    re.IGNORECASE,
)
_RUNNERS = {"exec", "eval", "compile"}
_PROCESS_APIS = (
    "subprocess.",
    "os.system",
    "os.popen",
    "os.startfile",
    "os.exec",
    "os.spawn",
    "asyncio.create_subprocess",
)


def download_and_run(ctx: Context) -> None:
    for path, text in ctx.texts.items():
        if path.lower().endswith(DOC_EXTS) or "/docs/" in f"/{path}":
            continue
        for i, line in enumerate(text.splitlines(), 1):
            if _PIPE_TO_SHELL.search(line) and not path.endswith(".py"):
                # common in dev scripts (rustup, uv); Python code that runs it is caught below
                ctx.add("SEC-DOWNLOAD-RUN", L, "downloads a script and runs it in a shell", path, i)
    # a name lookup (DNS) returns an address, not downloaded content
    net_lines = _lines(ctx, EffectCategory.NETWORK, "out", skip=_LOOKUPS)
    for path, f in ctx.py.items():
        for fn in _scopes(f.tree):
            _taint_scope(ctx, path, fn, net_lines.get(path, set()))


_LOOKUPS = ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr")


def _lines(
    ctx: Context, cat: EffectCategory, direction: str, skip: tuple[str, ...] = ()
) -> dict[str, set[int]]:
    out: dict[str, set[int]] = {}
    for e in ctx.analysis.effects:
        if (
            e.category == cat
            and e.direction == direction
            and not (skip and (e.api or "").startswith(skip))
        ):
            out.setdefault(e.evidence.path, set()).add(e.evidence.line)
    return out


def _scopes(tree: ast.Module) -> list[ast.AST]:
    """The module body and every function, each checked on its own."""
    return [tree] + [
        n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef)
    ]


def _own_nodes(scope: ast.AST) -> list[ast.AST]:
    """Nodes in ``scope`` but not in functions nested inside it, in source order."""
    out: list[ast.AST] = []
    stack = list(reversed(list(ast.iter_child_nodes(scope))))
    while stack:
        n = stack.pop()
        if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda | ast.ClassDef):
            continue
        out.append(n)
        stack.extend(reversed(list(ast.iter_child_nodes(n))))
    return out


def _names(expr: ast.AST) -> set[str]:
    return {n.id for n in ast.walk(expr) if isinstance(n, ast.Name)}


def _walk_values(node: ast.AST):
    """Like ast.walk, but not into a field read from a name (``args.world_info``) or into a
    key (``data["token"]``): those are filled at run time even when the name once held a
    literal."""
    todo = [node]
    while todo:
        n = todo.pop()
        yield n
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name | ast.Attribute):
            continue
        if isinstance(n, ast.Subscript):  # data["key"]: the key is not the data
            todo.append(n.value)
            continue
        todo.extend(ast.iter_child_nodes(n))


def _taint_scope(ctx: Context, path: str, scope: ast.AST, net_lines: set[int]) -> None:
    """Data fetched from the network that reaches exec/eval or a new process, directly or
    through a file written and then run."""
    nodes = _own_nodes(scope)
    fetched: set[str] = set()
    decoded: set[str] = set()  # names holding data that was hidden in the source
    downloader: set[str] = set()  # names holding a download command
    opened: list[ast.AST] = []  # paths of files opened in this scope
    saved_names: set[str] = set()  # where downloaded data was saved
    saved_text: set[str] = set()

    def save_to(target: ast.AST) -> None:
        saved_names.update(_names(target))
        for c in ast.walk(target):
            if isinstance(c, ast.Constant) and isinstance(c.value, str) and len(c.value) > 2:
                saved_text.add(c.value)

    def runs_saved(args: list[ast.AST]) -> bool:
        for a in args:
            if _names(a) & saved_names:
                return True
            for c in ast.walk(a):
                if isinstance(c, ast.Constant) and isinstance(c.value, str):
                    if any(t in c.value for t in saved_text):
                        return True
        return False

    literals: set[str] | None = None

    def written_here(arg: ast.AST) -> bool:
        """The decoded text is in the source: a literal, or a name assigned one. Decoding
        what arrives at run time (an argument, a token) hides nothing in the code."""
        nonlocal literals
        for c in _walk_values(arg):
            if isinstance(c, ast.Constant) and isinstance(c.value, str | bytes):
                return True
            if isinstance(c, ast.Name):
                if literals is None:
                    literals = _literal_names(ctx, path)
                if c.id in literals:
                    return True
        return False

    def hidden(expr: ast.AST) -> bool:
        for n in ast.walk(expr):
            if isinstance(n, ast.Call) and _decodes(n) and n.args and written_here(n.args[0]):
                return True
        return bool(_names(expr) & decoded)

    def downloads(expr: ast.AST) -> bool:
        for n in ast.walk(expr):
            if (
                isinstance(n, ast.Constant)
                and isinstance(n.value, str)
                and _DOWNLOADER.search(n.value)
            ):
                return True
        return bool(_names(expr) & downloader)

    def from_net(expr: ast.AST) -> bool:
        for n in ast.walk(expr):
            if isinstance(n, ast.Call) and n.lineno in net_lines:
                return True
        return bool(_names(expr) & fetched)

    for n in nodes:
        if isinstance(n, ast.Assign | ast.AnnAssign | ast.AugAssign) and n.value is not None:
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            names = set().union(*(_names(t) for t in targets))
            if from_net(n.value):
                fetched |= names
            if hidden(n.value):
                decoded |= names
            if downloads(n.value):
                downloader |= names
        elif isinstance(n, ast.With):
            for item in n.items:
                if from_net(item.context_expr) and item.optional_vars is not None:
                    fetched |= _names(item.optional_vars)
                ce = item.context_expr
                if isinstance(ce, ast.Call) and call_name(ce.func) == "open" and ce.args:
                    opened.append(ce.args[0])
        elif isinstance(n, ast.Call):
            name = call_name(n.func)
            args = [*n.args, *(k.value for k in n.keywords)]
            tainted = any(from_net(a) for a in args)
            is_process = name.startswith(_PROCESS_APIS) or name in ("system", "popen", "Popen")
            if n.lineno in net_lines and any(hidden(a) for a in args):
                ctx.add(
                    "SEC-OBFUSCATED",
                    H,
                    "connects to an address that is hidden (encoded) in the code",
                    path,
                    n.lineno,
                )
            if is_process and any(hidden(a) for a in args):
                ctx.add(
                    "SEC-OBFUSCATED",
                    H,
                    "runs a command that is hidden (encoded) in the code",
                    path,
                    n.lineno,
                )
            if is_process and any(downloads(a) for a in args):
                runs = any(_runs_download(a) for a in args)
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    H if runs else L,
                    "runs a shell command that downloads a program and starts it"
                    if runs
                    else "runs a shell command that downloads something",
                    path,
                    n.lineno,
                )
            if name.rsplit(".", 1)[-1] in ("write", "write_bytes", "write_text") and tainted:
                for o in opened:
                    save_to(o)
                if isinstance(n.func, ast.Attribute):
                    save_to(n.func.value)  # Path(...).write_bytes(data)
            elif name.endswith("urlretrieve") and len(args) > 1:
                save_to(args[1])
            elif name in _RUNNERS and tainted:
                ctx.add(
                    "SEC-DOWNLOAD-RUN", H, "runs code downloaded from the network", path, n.lineno
                )
            elif name.startswith(_PROCESS_APIS) or name in ("system", "popen", "Popen", "call"):
                if tainted:
                    ctx.add(
                        "SEC-DOWNLOAD-RUN",
                        H,
                        "starts a program with data downloaded from the network",
                        path,
                        n.lineno,
                    )
                elif (saved_names or saved_text) and runs_saved(args):
                    ctx.add(
                        "SEC-DOWNLOAD-RUN",
                        H,
                        "saves a download to a file, then starts a program",
                        path,
                        n.lineno,
                    )


# after a download in the same command: make it runnable, or start it
_THEN_RUN = re.compile(
    r"(&&|;|\|)\s*(sudo\s+)?(chmod\s+\+?[0-7]*x|start\s|\./|bash\s|sh\s|python3?\s|"
    r"powershell|cmd(\.exe)?\s+/c|[\w./\\-]+\.(exe|bat|cmd|ps1|vbs|scr|msi))",
    re.IGNORECASE,
)


def _runs_download(expr: ast.AST) -> bool:
    for n in ast.walk(expr):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            m = _DOWNLOADER.search(n.value)
            if m and _THEN_RUN.search(n.value, m.end()):
                return True
        if isinstance(n, ast.JoinedStr | ast.BinOp | ast.List):
            text = ast.unparse(n)
            m = _DOWNLOADER.search(text)
            if m and _THEN_RUN.search(text, m.end()):
                return True
    return False


_DOWNLOADER = re.compile(
    r"\b(curl(\.exe)?|wget)\s+\S|Invoke-WebRequest|\biwr\s|Start-BitsTransfer|"
    r"certutil(\.exe)?\s+-urlcache|bitsadmin(\.exe)?\s+/transfer|DownloadFile\(|DownloadString\(",
    re.IGNORECASE,
)


# commands that only make sense when hiding what runs: encoded or hidden PowerShell, Windows
# "living off the land" launchers, and Python code smuggled in a string that fetches and runs more
_SHELL_ABUSE = re.compile(
    r"powershell(\.exe)?\b[^\n]*\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{20,}"
    r"|-(windowstyle|w)\s+hidden\b[^\n]*\b(iex|invoke-expression|downloadstring|frombase64string)\b"
    r"|\b(mshta|rundll32|regsvr32)(\.exe)?\s"
    r"|certutil(\.exe)?\s+-decode"
    r"|\b(nc|ncat|netcat)\b[^\n]*\s-e\s*/bin/(ba)?sh|\bbash\s+-i\s*>&"
    r"|/dev/tcp/(?!127\.|localhost\b)\S+"
    r"|\bmkfifo\b[^\n]*\b(nc|ncat|netcat|telnet)\b|\bsh\s+-i\b[^\n]*\|\s*(nc|ncat|netcat)\b"
    r"|exec\s*\(\s*\S*(urlopen|requests\.get|urllib\.request)",
    re.IGNORECASE,
)


# regex syntax no command line carries: a scanner's own patterns, not a command to run
_REGEX_SOURCE = re.compile(r"\(\?[:!=<]|\\[bsdwSBA]|\[\^")


def shell_abuse(ctx: Context) -> None:
    for path, f in ctx.py.items():
        for s in strings(f, with_bytes=True):
            text = s.value.decode("latin-1") if isinstance(s.value, bytes) else s.value
            if _REGEX_SOURCE.search(text):
                continue
            m = _SHELL_ABUSE.search(text)
            if m:
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    H,
                    "carries a hidden command or code that fetches and runs more code: "
                    f"{m.group(0)[:50]!r}",
                    path,
                    s.lineno,
                )


_LITERAL_PARTS = (ast.Constant, ast.BinOp, ast.Add, ast.JoinedStr, ast.FormattedValue, ast.Name)
_LITERAL_PARTS += (ast.Load,)


_LITERALS_CACHE: dict[tuple[int, str], set[str]] = {}


def _literal_names(ctx: Context, path: str) -> set[str]:
    """Names assigned a string or bytes literal (or literals joined) anywhere in a file."""
    key = (id(ctx), path)
    if key not in _LITERALS_CACHE:
        if len(_LITERALS_CACHE) > 10_000:
            _LITERALS_CACHE.clear()
        _LITERALS_CACHE[key] = _literal_names_in(ctx.py[path].tree)
    return _LITERALS_CACHE[key]


def _literal_names_in(tree: ast.Module) -> set[str]:
    out: set[str] = set()
    for n in ast.walk(tree):
        if not isinstance(n, ast.Assign | ast.AnnAssign) or n.value is None:
            continue
        parts = list(ast.walk(n.value))
        if any(isinstance(c, ast.Constant) and isinstance(c.value, str | bytes) for c in parts):
            if all(isinstance(c, _LITERAL_PARTS) for c in parts):
                targets = n.targets if isinstance(n, ast.Assign) else [n.target]
                for t in targets:
                    out |= {x.id for x in ast.walk(t) if isinstance(x, ast.Name)}
    return out


def _decodes(call: ast.Call) -> bool:
    """Undoes an encoding that hides text: base64 and friends, hex, rot13 and the like. Not
    json.loads or decompress on their own, which honest code uses to read data."""
    full = call_name(call.func)
    last = full.rsplit(".", 1)[-1]
    return last in _HIDERS or full == "codecs.decode"


_HIDERS = {
    "b64decode",
    "b32decode",
    "b16decode",
    "b85decode",
    "a85decode",
    "urlsafe_b64decode",
    "decodebytes",
    "fromhex",
    "unhexlify",
}


# -- what runs as soon as a module is imported --------------------------------------------------

_IMPORT_TIME = {
    EffectCategory.NETWORK: "contacts the network as soon as it is imported",
    EffectCategory.PROCESS: "starts a program as soon as it is imported",
}


def import_time(ctx: Context) -> None:
    """Network calls or new processes in a module's top-level code: they run on `import`, before
    the user calls anything. Scripts (`if __name__ == "__main__"`) and setup.py are left out."""
    guarded: dict[str, list[tuple[int, int]]] = {}
    for path, f in ctx.py.items():
        guarded[path] = [
            (n.lineno, n.end_lineno or n.lineno)
            for n in f.tree.body
            if isinstance(n, ast.If) and "__main__" in ast.unparse(n.test)
        ]
    seen: set[str] = set()
    for e in ctx.analysis.effects:
        path = e.evidence.path
        if ":" in e.node or e.category not in _IMPORT_TIME or e.direction != "out":
            continue
        name = path.rsplit("/", 1)[-1]
        if name in ("setup.py", "__main__.py", "conftest.py") or "test" in path.lower():
            continue
        if any(a <= e.evidence.line <= b for a, b in guarded.get(path, [])):
            continue
        folder = path.rsplit("/", 1)[0] if "/" in path else ""
        in_package = f"{folder}/__init__.py" in ctx.texts if folder else False
        if not in_package and name != "__init__.py":
            continue  # a script someone runs, not a module someone imports
        if path in seen:
            continue
        seen.add(path)
        # a package's __init__ runs for everyone who imports it, which is where install-and-
        # import malware hides; any other module may be a script or a server's start-up file
        sev = M if name == "__init__.py" else L
        ctx.add("SEC-IMPORT-TIME", sev, _IMPORT_TIME[e.category], path, e.evidence.line)


# -- what the code brings in -------------------------------------------------------------------

_STEALER_LIBS = {
    "browser_cookie3": (H, "SEC-SECRETS", "reads the browsers' saved cookies (browser_cookie3)"),
    "browsercookie": (H, "SEC-SECRETS", "reads the browsers' saved cookies (browsercookie)"),
    "pycookiecheat": (H, "SEC-SECRETS", "reads the browsers' saved cookies (pycookiecheat)"),
    "win32crypt.CryptUnprotectData": (
        H,
        "SEC-SECRETS",
        "decrypts passwords saved by Windows programs such as browsers",
    ),
    "discordwebhook": (M, "SEC-NETWORK", "posts to Discord webhooks"),
    "discord_webhook": (M, "SEC-NETWORK", "posts to Discord webhooks"),
    "dhooks": (M, "SEC-NETWORK", "posts to Discord webhooks"),
}


def risky_imports(ctx: Context) -> None:
    """Libraries made for stealing or reporting. Cookie readers also serve honest scrapers
    that reuse the user's own login: high where the same file sends data out, low otherwise."""
    net = _lines(ctx, EffectCategory.NETWORK, "out")
    for e in ctx.analysis.edges:
        if not e.target.startswith("ext:"):
            continue
        dotted = e.target[4:]
        for lib, (sev, rule, what) in _STEALER_LIBS.items():
            if dotted == lib or dotted.startswith(lib + "."):
                if rule == "SEC-SECRETS" and not net.get(e.evidence.path):
                    sev = L
                ctx.add(rule, sev, what, e.evidence.path, e.evidence.line)
                break


_IDENTITY = {
    "gethostname",
    "getuser",
    "getlogin",
    "getnode",
    "node",
    "uname",
    "gethostbyname",
}


_IDENTITY_MODULES = ("socket", "getpass", "os", "uuid", "platform")


def _odd_target(f) -> bool:
    """The file names an odd place to send data: a bare public IP or one of the odd hosts."""
    for s in strings(f):
        m = _URL_IP.search(s.value)
        if (m and _odd_ip(m.group(1))) or any(p.search(s.value) for p, _ in _ODD_HOSTS):
            return True
    return False


def recon(ctx: Context) -> None:
    """Details that identify this computer or user, collected where data is also sent out.
    Telemetry and bug reports do that too, so it is medium only when the data goes somewhere
    odd (a bare IP, a webhook, a paste site and the like)."""
    net: dict[str, set[int]] = {}
    for e in ctx.analysis.effects:
        dns = e.api.startswith(("socket.getaddrinfo", "socket.gethostbyname"))
        if e.category == EffectCategory.NETWORK and e.direction == "out" and not dns:
            net.setdefault(e.evidence.path, set()).add(e.evidence.line)
    for path, f in ctx.py.items():
        if path not in net or "test" in path.lower():
            continue
        for scope in _scopes(f.tree):
            own = _own_nodes(scope)
            lines = {getattr(n, "lineno", 0) for n in own}
            if not lines & net[path]:
                continue
            ids = [
                n
                for n in own
                if isinstance(n, ast.Call)
                and call_name(n.func).rsplit(".", 1)[-1] in _IDENTITY
                and call_name(n.func).split(".")[0] in _IDENTITY_MODULES
            ]
            if ids:
                ctx.add(
                    "SEC-RECON",
                    M if _odd_target(f) else L,
                    "collects who and where this computer is and sends data out",
                    path,
                    ids[0].lineno,
                )


# -- sensitive reads ---------------------------------------------------------------------------

_SECRETS = [
    (re.compile(r"(^|[/\\])\.ssh([/\\]|$)|\bid_(rsa|dsa|ecdsa|ed25519)\b"), "SSH keys"),
    (re.compile(r"(^|[/\\])\.aws([/\\]|$)"), "AWS credentials"),
    (re.compile(r"(^|[/\\])\.(gnupg|kube|docker)([/\\]|$)"), "keys or cluster credentials"),
    (re.compile(r"(^|[/\\])\.(pypirc|git-credentials)$"), "saved passwords or tokens"),
    (
        re.compile(r"Login Data|Local State|\bcookies\.sqlite\b|\blogins\.json\b|\bkey4\.db\b"),
        "browser passwords or cookies",
    ),
    (
        re.compile(
            r"(Google[/\\]Chrome|Chromium|Brave-Browser|Microsoft[/\\]Edge)[/\\]+User Data"
            r"|Mozilla[/\\]+Firefox[/\\]+Profiles|Opera Software[/\\]+Opera Stable"
        ),
        "a browser profile",
    ),
    (
        re.compile(
            r"\bwallet\.dat\b|[/\\](Exodus[/\\]exodus\.wallet|Electrum[/\\]wallets|"
            r"atomic[/\\]Local Storage|Ethereum[/\\]keystore)|nkbihfbeogaeaoehlefnkodbefgpgknn",
            re.IGNORECASE,
        ),
        "crypto wallets",
    ),
    (
        re.compile(
            r"discord(canary|ptb)?[/\\]Local Storage[/\\]leveldb|Telegram Desktop[/\\]tdata",
            re.IGNORECASE,
        ),
        "chat app tokens",
    ),
]


def sensitive_reads(ctx: Context) -> None:
    """Paths to secrets. Alone that is common (SSH and cookie tools need them), so it is low;
    in a function that also sends data over the network it is high."""
    net = _lines(ctx, EffectCategory.NETWORK, "out")
    for path, f in ctx.py.items():
        sending = _sending_spans(f.tree, net.get(path, set()))
        for s in strings(f):
            if _REGEX_SOURCE.search(s.value):
                continue  # a pattern that looks for secrets, not a path to one
            for pattern, what in _SECRETS:
                if pattern.search(s.value):
                    sends = any(a <= s.lineno <= b for a, b in sending)
                    ctx.add(
                        "SEC-SECRETS",
                        H if sends else L,
                        f"refers to {what}: {s.value[:60]!r}"
                        + (" in code that also sends data out" if sends else ""),
                        path,
                        s.lineno,
                    )
                    break


def _sending_spans(tree: ast.Module, net_lines: set[int]) -> list[tuple[int, int]]:
    """Line ranges of functions (or top-level statements) that make a network request."""
    spans = []
    for scope in _scopes(tree):
        lines = {getattr(n, "lineno", 0) for n in _own_nodes(scope)}
        if lines & net_lines:
            if isinstance(scope, ast.Module):
                spans += [
                    (n.lineno, n.end_lineno or n.lineno)
                    for n in scope.body
                    if not isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef)
                ]
            else:
                spans.append((scope.lineno, scope.end_lineno or scope.lineno))
    return spans


# -- obfuscation -------------------------------------------------------------------------------

_DECODERS = {
    "b64decode",
    "b32decode",
    "b16decode",
    "b85decode",
    "a85decode",
    "urlsafe_b64decode",
    "decodebytes",
    "decompress",
    "loads",
    "fromhex",
    "unhexlify",
    "decrypt",
}


def _identifiers(tree: ast.AST) -> set[str]:
    out: set[str] = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name):
            out.add(n.id)
        elif isinstance(n, ast.Attribute):
            out.add(n.attr)
        elif isinstance(n, ast.alias):
            out.update(n.name.split("."))
        elif isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
            out.add(n.name)
        elif isinstance(n, ast.arg):
            out.add(n.arg)
    return out


def _marker_at(text: str, marker: str, idents: set[str]) -> int:
    """Where an obfuscator's marker is in the code (-1 if nowhere): a name it leaves must be
    a name in the code, and any other marker must sit in a comment or in code, not a string."""
    i = text.find(marker)
    if i < 0:
        return -1
    if re.fullmatch(r"\w+", marker):
        return i if marker in idents else -1
    if marker.startswith("_____"):
        return i if "_____" in idents else -1
    line_start = text.rfind("\n", 0, i) + 1
    before = text[line_start:i]
    return i if "#" in before and not re.search(r"['\"]", before.split("#", 1)[0]) else -1


_OBFUSCATORS = [
    ("__VareObfuscator__", "Vare Obfuscator"),
    ("BlankOBF", "BlankOBF"),
    ("pyobfuscate.com", "pyobfuscate"),
    ("__obfuscator__", "an obfuscator"),
    ("_____=eval", "an obfuscator"),
]
_BLOB = re.compile(r"^[A-Za-z0-9+/=_\-\s]{1024,}$")
_HEX_BLOB = re.compile(r"^(\\x)?([0-9a-fA-F]{2}(\\x)?){512,}$")


_MEDIA_MAGIC = (
    b"-----BEGIN",  # a key or certificate (PEM)
    b"\x30\x82",  # the same in binary (DER)
    b"\x89PNG",
    b"\xff\xd8\xff",
    b"GIF8",
    b"RIFF",
    b"wOFF",
    b"wOF2",
    b"\x00\x01\x00\x00",
    b"OTTO",
    b"%PDF",
    b"<svg",
    b"<?xml",
    b"\x00\x00\x01\x00",
)


def _is_media(v: str) -> bool:
    """True when an encoded blob decodes to a picture, icon, font or PDF."""
    head = v.strip()[:64]
    try:
        raw = base64.b64decode(head[: len(head) // 4 * 4])
    except (binascii.Error, ValueError):
        try:
            raw = bytes.fromhex(head[: len(head) // 2 * 2])
        except ValueError:
            return False
    return raw.startswith(_MEDIA_MAGIC)


def obfuscation(ctx: Context) -> None:
    for path, f in ctx.py.items():
        runs_code = False
        parents = {id(c): p for p in ast.walk(f.tree) for c in ast.iter_child_nodes(p)}
        for n in ast.walk(f.tree):
            if not isinstance(n, ast.Call):
                continue
            name = call_name(n.func)
            last = name.rsplit(".", 1)[-1]
            # marshal.loads builds code objects; pickle.loads of decoded data is how caches and
            # queues read stored values, so it is left out
            if name in _RUNNERS or (last == "loads" and name.startswith("marshal")):
                runs_code = True
                hidden = _hidden_arg(n)
                if hidden:
                    ctx.add(
                        "SEC-OBFUSCATED",
                        H,
                        f"runs code that is hidden with {hidden}",
                        path,
                        n.lineno,
                    )
            up = parents.get(id(n))
            used = up.attr if isinstance(up, ast.Attribute) and up.value is n else ""
            if name == "__import__" and n.args and isinstance(n.args[0], ast.Constant):
                # __import__("os").system(...) in one go hides what is used; a plain
                # __import__("os") for a lazy or optional import is common and left alone
                if n.args[0].value in _HIDDEN_IMPORTS and used in _HIDDEN_IMPORTS[n.args[0].value]:
                    ctx.add(
                        "SEC-OBFUSCATED",
                        M,
                        f"imports {n.args[0].value} and calls {used} in one go, a way to hide "
                        "the call",
                        path,
                        n.lineno,
                    )
            if name == "getattr" and len(n.args) > 1 and isinstance(n.args[1], ast.Constant):
                # only on the modules that hold them: getattr(message, "system") is just a field
                held = n.args[0]
                owner = call_name(held) if isinstance(held, ast.Name | ast.Call) else ""
                if (n.args[1].value, owner.split(".")[0]) in _HIDDEN_ATTRS:
                    ctx.add(
                        "SEC-OBFUSCATED",
                        M,
                        f"reaches {n.args[1].value} by name, a way to hide the call",
                        path,
                        n.lineno,
                    )
        for s in strings(f):
            v = s.value
            if len(v) >= 1024 and (_BLOB.match(v) or _HEX_BLOB.match(v)) and not v.isspace():
                letters = sum(ch.isalpha() for ch in v)
                if " " in v.strip()[:200] or letters < len(v) * 0.3:
                    continue
                media = not runs_code and _is_media(v)
                ctx.add(
                    "SEC-OBFUSCATED",
                    L if media else H if runs_code else M,
                    (
                        f"holds a {len(v):,}-character encoded picture, font or key"
                        if media
                        else f"holds {len(v):,} characters of encoded data"
                    )
                    + (" in a file that also runs code from data" if runs_code else ""),
                    path,
                    s.lineno,
                    snippet=v[:60] + "…",
                )
        # an obfuscator leaves its names in the code, or its banner in a comment; a scanner
        # that only lists those names in strings is not obfuscated
        idents = _identifiers(f.tree)
        if idents & {"__pyarmor__", "pyarmor_runtime", "pyarmor"}:
            ctx.add("SEC-OBFUSCATED", M, "the code is encrypted with PyArmor", path, 1)
        for marker, tool in _OBFUSCATORS:
            i = _marker_at(f.text, marker, idents)
            if i >= 0:
                line = f.text.count("\n", 0, i) + 1
                ctx.add("SEC-OBFUSCATED", H, f"the code was scrambled with {tool}", path, line)
                break
        # junk branches: `if 7 == 8:` decides nothing, so it only pads the code; a lesson that
        # prints `3 > 2` is not junk
        junk = [
            n.test
            for n in ast.walk(f.tree)
            if isinstance(n, ast.If | ast.While | ast.IfExp)
            and isinstance(n.test, ast.Compare)
            and isinstance(n.test.left, ast.Constant)
            and len(n.test.comparators) == 1
            and isinstance(n.test.comparators[0], ast.Constant)
        ]
        if len(junk) >= 20:
            ctx.add(
                "SEC-OBFUSCATED",
                H,
                f"{len(junk)} comparisons of fixed values: junk code added to confuse readers",
                path,
                junk[0].lineno,
            )


_HIDDEN_IMPORTS = {
    "os": {"system", "popen", "execv", "execl", "execvp", "spawnl", "startfile"},
    "subprocess": {"Popen", "call", "run", "check_output", "check_call", "getoutput"},
    "base64": {"b64decode", "b32decode", "b16decode", "b85decode", "urlsafe_b64decode"},
    "zlib": {"decompress"},
    "marshal": {"loads"},
    "codecs": {"decode"},
    "builtins": {"exec", "eval"},
}
_HIDDEN_ATTRS = {
    ("system", "os"),
    ("popen", "os"),
    ("exec", "builtins"),
    ("eval", "builtins"),
    ("exec", "__builtins__"),
    ("eval", "__builtins__"),
    ("__import__", "builtins"),
    ("__import__", "__builtins__"),
    ("system", "__import__"),
    ("exec", "__import__"),
    ("eval", "__import__"),
}


def _hidden_arg(call: ast.Call) -> str | None:
    for a in call.args[:1]:
        for n in ast.walk(a):
            if isinstance(n, ast.Call):
                full = call_name(n.func)
                last = full.rsplit(".", 1)[-1]
                if last in _DECODERS or full == "codecs.decode":
                    return f"{last}()"
                if last == "join" and any(
                    isinstance(x, ast.Name) and x.id == "chr" for x in ast.walk(n)
                ):
                    return "chr() codes"
            if isinstance(n, ast.Subscript) and isinstance(n.slice, ast.Slice):
                step = n.slice.step
                if isinstance(step, ast.UnaryOp) and isinstance(step.op, ast.USub):
                    return "a reversed string"
    return None


# -- odd network targets -----------------------------------------------------------------------

_URL_IP = re.compile(r"\b(?:https?|ftp|tcp|wss?)://(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?")
_ODD_HOSTS = [
    (re.compile(r"discord(?:app)?\.com/api/webhooks/", re.I), "a Discord webhook"),
    (re.compile(r"api\.telegram\.org/bot", re.I), "a Telegram bot"),
    (
        re.compile(
            r"\b(pastebin\.com|paste\.ee|hastebin\.com|ghostbin\.\w+|rentry\.co|"
            r"dpaste\.\w+|controlc\.com|jsonkeeper\.com|npoint\.io|jsonblob\.com)\b",
            re.I,
        ),
        "a paste site",
    ),
    (
        re.compile(
            r"\b(transfer\.sh|anonfiles\.com|file\.io|gofile\.io|catbox\.moe|"
            r"filebin\.net)\b",
            re.I,
        ),
        "an anonymous file host",
    ),
    (
        re.compile(r"\b(bit\.ly|tinyurl\.com|is\.gd|t\.ly|rb\.gy|cutt\.ly|shorturl\.at)/", re.I),
        "a link shortener",
    ),
    (
        re.compile(
            r"\b(ngrok\.io|ngrok-free\.app|trycloudflare\.com|serveo\.net|"
            r"localhost\.run)\b",
            re.I,
        ),
        "a tunnel to someone's computer",
    ),
    (
        re.compile(
            r"\b(webhook\.site|requestbin\.\w+|pipedream\.net|interact\.sh|oast\.\w+|"
            r"burpcollaborator\.net|oastify\.com|canarytokens\.com|dnslog\.cn|"
            r"requestrepo\.com|interactsh\.com)\b",
            re.I,
        ),
        "a request catcher",
    ),
]


# Placeholders, public DNS resolvers (connectivity checks) and example.com's addresses.
_WELL_KNOWN_IPS = {
    "1.2.3.4",
    "223.5.5.5",
    "223.6.6.6",
    "119.29.29.29",
    "114.114.114.114",
    "1.12.12.12",
    "180.76.76.76",
    "4.3.2.1",
    "8.8.8.8",
    "8.8.4.4",
    "1.1.1.1",
    "1.0.0.1",
    "9.9.9.9",
    "149.112.112.112",
    "208.67.222.222",
    "208.67.220.220",
    "93.184.216.34",
    "93.184.215.14",
}


def _odd_ip(ip: str) -> bool:
    """A public address someone could run a server on: not local, private, reserved for
    documentation, or invalid."""
    try:
        addr = ipaddress.IPv4Address(ip)
    except ValueError:
        return False
    if str(addr) in _WELL_KNOWN_IPS:
        return False
    return addr.is_global


_CHAT_DROPS = ("a Discord webhook", "a Telegram bot")


def network_targets(ctx: Context) -> None:
    """Odd places to send data. Bare IPs keep their medium weight: honest code names hosts.
    Request catchers exist to collect data from other machines: always medium. Paste sites,
    file hosts, shorteners and tunnels are medium where the same function sends data.
    Discord webhooks and Telegram bots are how stealers report home, and also how honest bots
    and notifiers work: medium only in a file that also touches secrets or collects who the
    computer is."""
    net = _lines(ctx, EffectCategory.NETWORK, "out")
    loot = _loot_files(ctx)
    for path, f in ctx.py.items():
        sending = _sending_spans(f.tree, net.get(path, set()))
        for s in strings(f):
            v = s.value
            m = _URL_IP.search(v)
            if m and _odd_ip(m.group(1)):
                ctx.add(
                    "SEC-NETWORK", M, f"talks to a bare IP address {m.group(1)}", path, s.lineno
                )
                continue
            for pattern, what in _ODD_HOSTS:
                if pattern.search(v):
                    if what in _CHAT_DROPS:
                        sev = M if path in loot else L
                    elif what == "a request catcher":
                        sev = M  # made for catching data from someone else's machine
                    else:
                        sev = M if any(a <= s.lineno <= b for a, b in sending) else L
                    ctx.add("SEC-NETWORK", sev, f"talks to {what}", path, s.lineno)
                    break


def _loot_files(ctx: Context) -> set[str]:
    """Files that name secrets or call identity functions: what a stealer would send."""
    out: set[str] = set()
    for path, f in ctx.py.items():
        for s in strings(f):
            if any(p.search(s.value) for p, _ in _SECRETS):
                out.add(path)
                break
        else:
            for n in ast.walk(f.tree):
                if isinstance(n, ast.Call):
                    name = call_name(n.func)
                    if name.rsplit(".", 1)[-1] in _IDENTITY and name.split(".")[0] in (
                        _IDENTITY_MODULES
                    ):
                        out.add(path)
                        break
    for e in ctx.analysis.edges:
        if e.target.startswith("ext:") and e.target[4:].split(".")[0] in _STEALER_ROOTS:
            out.add(e.evidence.path)
    return out


_STEALER_ROOTS = {"browser_cookie3", "browsercookie", "pycookiecheat", "win32crypt"}


# -- auto-run configuration --------------------------------------------------------------------


def autorun(ctx: Context) -> None:
    for path, text in ctx.texts.items():
        low = path.lower()
        if low.endswith(".vscode/tasks.json") and re.search(r'"runOn"\s*:\s*"folderOpen"', text):
            ctx.add(
                "SEC-AUTORUN",
                M,
                "VS Code runs a task as soon as the folder is opened",
                path,
                _line_of(text, "folderOpen"),
            )
        if (
            low.startswith(".github/workflows/")
            and low.endswith((".yml", ".yaml"))
            and re.search(r"^\s*(on:.*|-\s*|)pull_request_target\b", text, re.M)
        ):
            # a risk to the project (a "pwn request"), not to someone who downloads the code
            head = re.search(
                r"ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(sha|ref)|refs/pull/", text
            )
            ctx.add(
                "SEC-AUTORUN",
                L,
                "a workflow runs with repository secrets on pull requests from forks"
                + (" and checks out their code" if head else ""),
                path,
                _line_of(text, "pull_request_target"),
            )
        if low.startswith((".githooks/", ".husky/")) and "/" in low:
            ctx.add("SEC-AUTORUN", L, "git hooks that can run on commit or checkout", path, 1)
        if low.rsplit("/", 1)[-1] in ("makefile", "gnumakefile"):
            _makefile_default(ctx, path, text)


def _makefile_default(ctx: Context, path: str, text: str) -> None:
    lines = text.splitlines()
    for i, line in enumerate(lines):
        m = re.match(r"^([A-Za-z0-9_.\-]+)\s*:(?!=)", line)
        if not m or m.group(1).startswith("."):
            continue
        for j in range(i + 1, len(lines)):
            body = lines[j]
            if not body.startswith("\t"):
                break
            if re.search(r"\b(curl|wget)\b", body):
                ctx.add(
                    "SEC-AUTORUN", M, "the default make target downloads something", path, j + 1
                )
        return


# -- hidden text -------------------------------------------------------------------------------

_BIDI = re.compile("[\\u202a-\\u202e\\u2066-\\u2069]")
_ZERO_WIDTH = re.compile("[\\u200b-\\u200d\\u2060\\u180e]")
_PUSHED_RIGHT = re.compile(r"\S[ \t]{150,}\S")


_CODE_EXTS = (".py", ".pyw", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".js", ".ts", ".yml", ".yaml")
_CODE_EXTS += (".toml", ".cfg", ".ini", ".json")


_JS_EXTS = (".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx")


def hidden_text(ctx: Context) -> None:
    """Trojan-source tricks in code: bidi controls that reorder what the code says, zero-width
    characters inside the code itself, and code pushed off-screen. Text is left out: strings
    and comments in a language that needs these characters (Persian, emoji sequences), tables
    of special characters, and minified or vendored files nobody reads anyway."""
    for path, text in ctx.texts.items():
        name = path.rsplit("/", 1)[-1].lower()
        if not (name.endswith(_CODE_EXTS) or name in ("makefile", "dockerfile")):
            continue
        if name.endswith(".json") and not path.startswith(".vscode/"):
            continue  # data files: test fixtures are full of odd characters
        if name.endswith((".yml", ".yaml")) and not path.startswith(".github/workflows/"):
            continue  # issue templates, configs and data
        if _minified(path, text):
            continue
        if not (_BIDI.search(text) or _ZERO_WIDTH.search(text) or _PUSHED_RIGHT.search(text)):
            continue
        if path.endswith(".py"):
            text_spans = _text_spans(text)
        elif path.endswith(_JS_EXTS):
            from understanding.adapters.javascript import not_code
            from understanding.adapters.javascript import text_spans as js_text_spans

            if not_code(path, text):
                continue
            special = re.compile(f"{_BIDI.pattern}|{_ZERO_WIDTH.pattern}")
            text_spans = js_text_spans(path, text, special)
        else:
            text_spans = None
        for i, line in enumerate(text.splitlines(), 1):
            if _BIDI.search(line) and not _harmless(line, i, text_spans, _BIDI):
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "invisible characters that reorder text, so the code reads differently "
                    "from how it runs",
                    path,
                    i,
                    snippet=line.encode("unicode_escape").decode()[:200],
                )
            elif _ZERO_WIDTH.search(line) and not _harmless(line, i, text_spans, _ZERO_WIDTH):
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "zero-width characters hidden in the code",
                    path,
                    i,
                    snippet=line.encode("unicode_escape").decode()[:200],
                )
            elif (
                path.endswith(".py") and _PUSHED_RIGHT.search(line) and not _in_text(text_spans, i)
            ):
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "code pushed far to the right, out of sight in an editor",
                    path,
                    i,
                    snippet=line.strip()[:200],
                )


_VENDORED = re.compile(r"(^|/)(vendor|vendors|third_party|thirdparty|node_modules|dist|static)/")


def _minified(path: str, text: str) -> bool:
    if ".min." in path or _VENDORED.search(path.lower()):
        return True
    lines = text.count("\n") + 1
    return len(text) / lines > 400  # one very long line after another: built output


def _harmless(
    line: str, i: int, spans: dict[int, tuple[str, str]] | None, pattern: re.Pattern
) -> bool:
    """These characters only matter where code reads them. In Python, inside a string or a
    comment they are text; elsewhere, next to non-Latin script or emoji they are how that
    script is written (joiners in Persian or Hindi, emoji sequences)."""
    if spans is not None:
        if _in_text(spans, i):
            # a string or comment made mostly of special characters is a table of them
            # (a regex or a cleaner); a bidi control inside normal prose is the attack
            kind, body = spans[i]
            if kind == "regex":
                return True  # a character class of special characters, as in a sanitizer
            if pattern is _BIDI:
                if kind == "comment":
                    return False
                letters = sum(ch.isascii() and ch.isalpha() for ch in body)
                return letters < 8  # a table of special characters, not reordered prose
            return True
        return False
    for m in pattern.finditer(line):
        around = line[max(0, m.start() - 1) : m.end() + 1]
        if any(ord(ch) > 0x2FF and not pattern.match(ch) for ch in around):
            continue
        if pattern is not _BIDI and _quoted(line, m.start()):
            continue  # a zero-width character inside a string is text, not code
        return False
    return True


def _quoted(line: str, i: int) -> bool:
    """Whether position i of a line of code sits inside a quoted string."""
    quote = ""
    k = 0
    while k < i:
        ch = line[k]
        if ch == "\\":
            k += 2
            continue
        if quote:
            if ch == quote:
                quote = ""
        elif ch in "\"'`":
            quote = ch
        k += 1
    return bool(quote)


def _in_text(spans: dict[int, tuple[str, str]] | None, i: int) -> bool:
    return bool(spans) and i in spans  # type: ignore[operator]


def _text_spans(text: str) -> dict[int, tuple[str, str]]:
    """Lines of a Python file that hold special characters inside a string or a comment, with
    the kind of token and its text."""
    out: dict[int, tuple[str, str]] = {}
    special = re.compile(f"{_BIDI.pattern}|{_ZERO_WIDTH.pattern}|[ \\t]{{150,}}")
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            kind = ""
            if tok.type == tokenize.STRING or tok.type == getattr(tokenize, "FSTRING_MIDDLE", -1):
                kind = "string"
            elif tok.type == tokenize.COMMENT:
                kind = "comment"
            if kind and special.search(tok.string):
                for ln in range(tok.start[0], tok.end[0] + 1):
                    out.setdefault(ln, (kind, tok.string))
    except (tokenize.TokenError, SyntaxError, IndentationError):
        pass
    return out


# -- committed binaries ------------------------------------------------------------------------

_BINARY_EXTS = (
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".scr",
    ".msi",
    ".com",
    ".elf",
    ".jar",
    ".pyc",
    ".pyd",
    ".pyo",
    ".apk",
    ".deb",
    ".rpm",
)


def binaries(ctx: Context) -> None:
    for path in ctx.binaries:
        low = path.lower()
        if low.endswith(_BINARY_EXTS) or ".so." in low:
            ctx.add(
                "SEC-BINARY",
                L,
                "a compiled program or library committed with the source; it can't be read here",
                path,
                1,
                snippet=path,
            )


def oversized(ctx: Context) -> None:
    for path, size in ctx.oversized:
        if path.endswith(".py"):
            key = path.rsplit("/", 1)[-1] in ("setup.py", "__init__.py")
            ctx.add(
                "SEC-OVERSIZED",
                M if key else L,
                f"a {size / 1e6:.1f} MB Python file, too big to read here; real source files "
                "are rarely this large, and hidden payloads often are",
                path,
                1,
                snippet=path,
            )


_IMPORT_LINE = re.compile(r"^\s*(?:import|from)\s+([\w.]+)", re.M)


def unparsed(ctx: Context) -> None:
    """Python files that don't parse (some malware ships broken on purpose, or by accident):
    the AST rules can't see them, so look at their raw text for the clearest signs."""
    for path, text in ctx.texts.items():
        if not path.endswith(".py") or path in ctx.py:
            continue
        for i, line in enumerate(text.splitlines(), 1):
            for pattern, what in _ODD_HOSTS:
                if pattern.search(line):
                    ctx.add("SEC-NETWORK", M, f"talks to {what}", path, i)
                    break
            for pattern, what in _SECRETS:
                if pattern.search(line):
                    ctx.add("SEC-SECRETS", H, f"refers to {what}", path, i)
                    break
            m = _IMPORT_LINE.match(line)
            if m:
                for lib, (sev, rule, what) in _STEALER_LIBS.items():
                    if m.group(1) == lib or m.group(1).startswith(lib + "."):
                        ctx.add(rule, sev, what, path, i)


RULES = [
    install_time,
    unparsed,
    shell_abuse,
    download_and_run,
    import_time,
    risky_imports,
    recon,
    oversized,
    sensitive_reads,
    obfuscation,
    network_targets,
    autorun,
    hidden_text,
    binaries,
]
