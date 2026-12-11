"""What JavaScript and TypeScript code does to the world outside it.

Names are written as the adapter names them, without ``ext:``: a Node module and its member
(``child_process.exec``, ``fs.writeFileSync``), a library call (``axios.post``) or one of the
language's globals (``fetch``, ``eval``). Only calls that really reach outside are listed.
"""

from __future__ import annotations

from understanding.schema import EffectCategory as C

Effect = tuple[C, str, str]

NET_OUT = (C.NETWORK, "out", "network request")
SERVE = (C.NETWORK, "in", "listens for network requests")
PROC = (C.PROCESS, "out", "starts a program")
WRITE = (C.FS, "out", "changes files")
READ = (C.FS, "in", "reads files")
ENV_IN = (C.ENV, "in", "reads an environment variable")
ENV_OUT = (C.ENV, "out", "sets an environment variable")
CODE = (C.CODE, "in", "runs code built at run time")
INPUT = (C.INPUT, "in", "reads what the user types or passes")

_VERBS = ("get", "post", "put", "patch", "delete", "head", "options", "request")
_FS_WRITE = (
    "writeFile appendFile rm rmdir unlink mkdir rename copyFile cp chmod chown symlink "
    "link truncate createWriteStream mkdtemp"
).split()
_FS_READ = "readFile readdir createReadStream opendir readlink".split()

CALLS: dict[str, Effect] = {
    # network
    "fetch": NET_OUT,
    "XMLHttpRequest": NET_OUT,
    "WebSocket": NET_OUT,
    **{f"axios.{v}": NET_OUT for v in _VERBS},
    "axios": NET_OUT,
    **{f"got.{v}": NET_OUT for v in _VERBS},
    "got": NET_OUT,
    "node-fetch": NET_OUT,
    "undici.request": NET_OUT,
    "undici.fetch": NET_OUT,
    "request": NET_OUT,
    "superagent.get": NET_OUT,
    "superagent.post": NET_OUT,
    "http.request": NET_OUT,
    "http.get": NET_OUT,
    "https.request": NET_OUT,
    "https.get": NET_OUT,
    "net.connect": NET_OUT,
    "net.createConnection": NET_OUT,
    "tls.connect": NET_OUT,
    "dgram.createSocket": NET_OUT,
    "ws": NET_OUT,
    "http.createServer": SERVE,
    "https.createServer": SERVE,
    "net.createServer": SERVE,
    "net.Socket.connect": NET_OUT,
    **{
        f"dns.{f}": NET_OUT
        for f in ("lookup", "resolve", "resolve4", "resolve6", "resolveTxt", "resolveAny")
    },
    **{f"dns.promises.{f}": NET_OUT for f in ("lookup", "resolve", "resolve4", "resolveTxt")},
    "express.listen": SERVE,
    "fastify.listen": SERVE,
    # processes
    **{
        f"child_process.{f}": PROC
        for f in ("exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork")
    },
    "execa": PROC,
    "execa.execa": PROC,
    "execa.execaSync": PROC,
    "execa.command": PROC,
    "shelljs.exec": PROC,
    "cross-spawn": PROC,
    # files
    **{f"fs.{f}": WRITE for f in _FS_WRITE},
    **{f"fs.{f}Sync": WRITE for f in _FS_WRITE},
    **{f"fs.{f}": READ for f in _FS_READ},
    **{f"fs.{f}Sync": READ for f in _FS_READ},
    **{f"fs.promises.{f}": WRITE for f in _FS_WRITE},
    **{f"fs.promises.{f}": READ for f in _FS_READ},
    "fs-extra.outputFile": WRITE,
    "fs-extra.remove": WRITE,
    "fs-extra.copy": WRITE,
    "fs-extra.writeJson": WRITE,
    "fs-extra.readJson": READ,
    "rimraf": WRITE,
    # environment
    "dotenv.config": ENV_IN,
    # code from data
    "eval": CODE,
    "Function": CODE,
    "Function.constructor": CODE,
    "vm.runInNewContext": CODE,
    "vm.runInThisContext": CODE,
    "vm.runInContext": CODE,
    "vm.Script": CODE,
    "vm.compileFunction": CODE,
    "module.createRequire": (C.CODE, "in", "loads a module named at run time"),
    # user input
    "readline.createInterface": INPUT,
    "prompt": INPUT,
    "inquirer.prompt": INPUT,
    "prompts": INPUT,
}

# globals that are called by name and have an effect, beyond the language's own
GLOBAL_CALLS = frozenset({"fetch", "eval", "Function", "XMLHttpRequest", "WebSocket", "prompt"})

# calls that make a web server whose `.get('/path', ...)` adds a route
_SERVER_FACTORIES = frozenset(
    {"express", "express.Router", "fastify", "koa-router", "@koa/router", "hono.Hono", "Hono"}
)

CLI_PARSERS = frozenset(
    {
        "commander.Command",
        "commander.program",
        "commander.command",
        "yargs",
        "yargs.yargs",
        "yargs.command",
        "cac",
        "meow",
        "minimist",
        "util.parseArgs",
    }
)


def is_server_factory(api: str) -> bool:
    return api in _SERVER_FACTORIES


def lookup(api: str) -> Effect | None:
    """The effect of calling ``api``; promise variants (``fs/promises``) map to ``fs``."""
    if api.startswith("fs/promises."):
        api = "fs." + api[len("fs/promises.") :]
    if api.startswith("global:"):
        api = api[7:]
    return CALLS.get(api)


def literal_arg(text: bytes, call) -> str | None:
    """The first argument when it is a short string literal, for the effect's detail."""
    args = call.child_by_field_name("arguments")
    if args is None or not args.named_children:
        return None
    first = args.named_children[0]
    if first.type != "string":
        return None
    value = "".join(
        text[c.start_byte : c.end_byte].decode("utf-8", errors="replace")
        for c in first.named_children
        if c.type == "string_fragment"
    )
    return value if len(value) <= 80 else value[:79] + "…"
