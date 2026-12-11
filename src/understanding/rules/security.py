"""Security rules: code that is suspicious or malicious. Findings are painted red on the map.

Each rule reads the parsed facts and the files, never runs anything, and reports evidence: the
file, the line and the code itself. The rules look for what malicious packages do (run code at
install time, download and run programs, read secrets, hide their code, call home to odd
places), so a match is a reason to read the code, not proof of intent.
"""

from __future__ import annotations

import ast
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


def install_time(ctx: Context) -> None:
    for e in ctx.analysis.effects:
        path = e.evidence.path
        if path.rsplit("/", 1)[-1] != "setup.py":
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
        if path.rsplit("/", 1)[-1] != "setup.py":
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
    net_lines = _lines(ctx, EffectCategory.NETWORK, "out")
    for path, f in ctx.py.items():
        for fn in _scopes(f.tree):
            _taint_scope(ctx, path, fn, net_lines.get(path, set()))


def _lines(ctx: Context, cat: EffectCategory, direction: str) -> dict[str, set[int]]:
    out: dict[str, set[int]] = {}
    for e in ctx.analysis.effects:
        if e.category == cat and e.direction == direction:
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


def _taint_scope(ctx: Context, path: str, scope: ast.AST, net_lines: set[int]) -> None:
    """Data fetched from the network that reaches exec/eval or a new process, directly or
    through a file written and then run."""
    nodes = _own_nodes(scope)
    fetched: set[str] = set()
    decoded: set[str] = set()  # names holding data that was hidden in the source
    downloader: set[str] = set()  # names holding a download command
    written = False

    def hidden(expr: ast.AST) -> bool:
        for n in ast.walk(expr):
            if isinstance(n, ast.Call) and _decodes(n):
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
                ctx.add(
                    "SEC-DOWNLOAD-RUN",
                    H,
                    "runs a shell command that downloads something",
                    path,
                    n.lineno,
                )
                written = True
            if name.rsplit(".", 1)[-1] in ("write", "write_bytes", "write_text") and tainted:
                written = True
            elif name.endswith("urlretrieve"):
                written = True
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
                elif written:
                    ctx.add(
                        "SEC-DOWNLOAD-RUN",
                        H,
                        "saves a download to a file, then starts a program",
                        path,
                        n.lineno,
                    )


_DOWNLOADER = re.compile(
    r"\b(curl(\.exe)?|wget)\s+\S|Invoke-WebRequest|\biwr\s|Start-BitsTransfer|"
    r"certutil(\.exe)?\s+-urlcache|bitsadmin(\.exe)?\s+/transfer|DownloadFile\(|DownloadString\(",
    re.IGNORECASE,
)


# commands that only make sense when hiding what runs: encoded or hidden PowerShell, Windows
# "living off the land" launchers, and Python code smuggled in a string that fetches and runs more
_SHELL_ABUSE = re.compile(
    r"powershell(\.exe)?\b[^\n]*\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{20,}"
    r"|-(windowstyle|w)\s+hidden\b"
    r"|\b(mshta|rundll32|regsvr32)(\.exe)?\s"
    r"|certutil(\.exe)?\s+-decode"
    r"|\b(nc|ncat|netcat)\b[^\n]*\s-e\s*/bin/(ba)?sh|/dev/tcp/\S+|\bbash\s+-i\s*>&"
    r"|exec\s*\(\s*\S*(urlopen|requests\.get|urllib\.request)",
    re.IGNORECASE,
)


def shell_abuse(ctx: Context) -> None:
    for path, f in ctx.py.items():
        for s in strings(f, with_bytes=True):
            text = s.value.decode("latin-1") if isinstance(s.value, bytes) else s.value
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


def _decodes(call: ast.Call) -> bool:
    full = call_name(call.func)
    last = full.rsplit(".", 1)[-1]
    return last in _DECODERS or full == "codecs.decode"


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
        ctx.add("SEC-IMPORT-TIME", M, _IMPORT_TIME[e.category], path, e.evidence.line)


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
    for e in ctx.analysis.edges:
        if not e.target.startswith("ext:"):
            continue
        dotted = e.target[4:]
        for lib, (sev, rule, what) in _STEALER_LIBS.items():
            if dotted == lib or dotted.startswith(lib + "."):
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


def recon(ctx: Context) -> None:
    """Details that identify this computer or user, collected where data is also sent out."""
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
                    M,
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
_OBFUSCATORS = [
    ("__VareObfuscator__", "Vare Obfuscator"),
    ("BlankOBF", "BlankOBF"),
    ("pyobfuscate.com", "pyobfuscate"),
    ("__obfuscator__", "an obfuscator"),
    ("_____=eval", "an obfuscator"),
]
_BLOB = re.compile(r"^[A-Za-z0-9+/=_\-\s]{1024,}$")
_HEX_BLOB = re.compile(r"^(\\x)?([0-9a-fA-F]{2}(\\x)?){512,}$")


def obfuscation(ctx: Context) -> None:
    for path, f in ctx.py.items():
        runs_code = False
        for n in ast.walk(f.tree):
            if not isinstance(n, ast.Call):
                continue
            name = call_name(n.func)
            last = name.rsplit(".", 1)[-1]
            if name in _RUNNERS or (last == "loads" and name.startswith(("marshal", "pickle"))):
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
            if name == "__import__" and n.args and isinstance(n.args[0], ast.Constant):
                if n.args[0].value in ("base64", "zlib", "marshal", "codecs", "os", "subprocess"):
                    ctx.add(
                        "SEC-OBFUSCATED",
                        M,
                        f"imports {n.args[0].value} in a way that hides the import",
                        path,
                        n.lineno,
                    )
            if name == "getattr" and len(n.args) > 1 and isinstance(n.args[1], ast.Constant):
                if n.args[1].value in ("exec", "eval", "system", "__import__"):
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
                ctx.add(
                    "SEC-OBFUSCATED",
                    H if runs_code else M,
                    f"holds {len(v):,} characters of encoded data"
                    + (" in a file that also runs code from data" if runs_code else ""),
                    path,
                    s.lineno,
                    snippet=v[:60] + "…",
                )
        if "__pyarmor__" in f.text or "pyarmor_runtime" in f.text:
            ctx.add("SEC-OBFUSCATED", M, "the code is encrypted with PyArmor", path, 1)
        for marker, tool in _OBFUSCATORS:
            i = f.text.find(marker)
            if i >= 0:
                line = f.text.count("\n", 0, i) + 1
                ctx.add("SEC-OBFUSCATED", H, f"the code was scrambled with {tool}", path, line)
                break
        junk = [
            n
            for n in ast.walk(f.tree)
            if isinstance(n, ast.Compare)
            and isinstance(n.left, ast.Constant)
            and len(n.comparators) == 1
            and isinstance(n.comparators[0], ast.Constant)
        ]
        if len(junk) >= 20:
            ctx.add(
                "SEC-OBFUSCATED",
                H,
                f"{len(junk)} comparisons of fixed values: junk code added to confuse readers",
                path,
                junk[0].lineno,
            )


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
            r"dpaste\.\w+|controlc\.com)\b",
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
            r"burpcollaborator\.net|oastify\.com|canarytokens\.com|dnslog\.cn)\b",
            re.I,
        ),
        "a request catcher",
    ),
]


def _odd_ip(ip: str) -> bool:
    """A public address someone could run a server on: not local, private, reserved for
    documentation, or invalid."""
    try:
        addr = ipaddress.IPv4Address(ip)
    except ValueError:
        return False
    if str(addr) in ("1.2.3.4", "4.3.2.1"):
        return False
    return addr.is_global


def network_targets(ctx: Context) -> None:
    for path, f in ctx.py.items():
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
                    ctx.add("SEC-NETWORK", M, f"talks to {what}", path, s.lineno)
                    break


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
        if low.startswith(".github/workflows/") and "pull_request_target" in text:
            head = re.search(r"github\.event\.pull_request\.head\.(sha|ref)", text)
            ctx.add(
                "SEC-AUTORUN",
                H if head else L,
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


def hidden_text(ctx: Context) -> None:
    """Trojan-source tricks in code: bidi controls anywhere, zero-width characters outside
    string literals, and code pushed off-screen."""
    for path, text in ctx.texts.items():
        name = path.rsplit("/", 1)[-1].lower()
        if not (name.endswith(_CODE_EXTS) or name in ("makefile", "dockerfile")):
            continue
        if name.endswith(".json") and not path.startswith(".vscode/"):
            continue  # data files: test fixtures are full of odd characters
        in_strings = _string_lines(text) if path.endswith(".py") else set()
        for i, line in enumerate(text.splitlines(), 1):
            if _BIDI.search(line):
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "invisible characters that reorder text, so the code reads differently "
                    "from how it runs",
                    path,
                    i,
                    snippet=line.encode("unicode_escape").decode()[:200],
                )
            elif _ZERO_WIDTH.search(line) and i not in in_strings:
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "zero-width characters hidden in the code",
                    path,
                    i,
                    snippet=line.encode("unicode_escape").decode()[:200],
                )
            elif path.endswith(".py") and _PUSHED_RIGHT.search(line):
                ctx.add(
                    "SEC-HIDDEN-TEXT",
                    M,
                    "code pushed far to the right, out of sight in an editor",
                    path,
                    i,
                    snippet=line.strip()[:200],
                )


def _string_lines(text: str) -> set[int]:
    """Lines whose zero-width characters sit inside string literals (test data, not code)."""
    out: set[int] = set()
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type == tokenize.STRING or tok.type == getattr(tokenize, "FSTRING_MIDDLE", -1):
                if _ZERO_WIDTH.search(tok.string):
                    out.update(range(tok.start[0], tok.end[0] + 1))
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
