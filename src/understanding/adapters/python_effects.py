"""What Python code does to the world outside it: its inputs, outputs and side effects.

The tables map fully qualified names of outside APIs (as the resolver names them, without the
``ext:`` prefix) to an effect. A name matches an entry when it equals it exactly; only
calls that really reach outside are listed, so ``requests.get`` counts and
``requests.Session.mount`` does not.

Directions: ``in`` brings data into the program (reading a file, an env var, a request),
``out`` sends or changes something outside it (writing a file, a request, a new process).
"""

from __future__ import annotations

import ast

from understanding.schema import EffectCategory as C

# (category, direction, what it is, in a few plain words)
Effect = tuple[C, str, str]

_NET_OUT = (C.NETWORK, "out", "network request")
_SERVE = (C.NETWORK, "in", "listens for network requests")
_PROC = (C.PROCESS, "out", "starts a program")
_WRITE = (C.FS, "out", "changes files")
_READ = (C.FS, "in", "reads files")
_ENV_IN = (C.ENV, "in", "reads an environment variable")
_ENV_OUT = (C.ENV, "out", "sets an environment variable")
_CODE = (C.CODE, "in", "runs code built at run time")
_LOAD = (C.CODE, "in", "loads objects that can run code")
_INPUT = (C.INPUT, "in", "reads what the user types or passes")

_HTTP_LIBS = (
    "requests",
    "requests.api",
    "requests.Session",
    "requests.sessions.Session",
    "httpx",
    "httpx.Client",
    "httpx.AsyncClient",
    "aiohttp.ClientSession",
)
_HTTP_VERBS = ("get", "post", "put", "patch", "delete", "head", "options", "request", "send")
_HTTP_VERBS += ("stream",)
_SUBPROCESS = (
    "run",
    "call",
    "check_call",
    "check_output",
    "Popen",
    "getoutput",
    "getstatusoutput",
)

CALLS: dict[str, Effect] = {
    # network (only the calls that actually talk to another machine)
    **{f"{lib}.{verb}": _NET_OUT for lib in _HTTP_LIBS for verb in _HTTP_VERBS},
    "urllib3.request": _NET_OUT,
    "urllib3.PoolManager.request": _NET_OUT,
    "urllib3.PoolManager.urlopen": _NET_OUT,
    "aiohttp.ClientSession.ws_connect": _NET_OUT,
    "urllib.request.urlopen": _NET_OUT,
    "urllib.request.urlretrieve": _NET_OUT,
    "urllib.request.OpenerDirector.open": _NET_OUT,
    "http.client.HTTPConnection.request": _NET_OUT,
    "http.client.HTTPSConnection.request": _NET_OUT,
    "socket.socket.connect": _NET_OUT,
    "socket.socket.sendto": _NET_OUT,
    "socket.create_connection": _NET_OUT,
    "socket.gethostbyname": _NET_OUT,
    "socket.getaddrinfo": _NET_OUT,
    "ftplib.FTP": _NET_OUT,
    "smtplib.SMTP": _NET_OUT,
    "smtplib.SMTP_SSL": _NET_OUT,
    "telnetlib.Telnet": _NET_OUT,
    "paramiko.SSHClient.connect": _NET_OUT,
    "websocket.create_connection": _NET_OUT,
    "websockets.connect": _NET_OUT,
    "dns.resolver.resolve": _NET_OUT,
    "dns.resolver.query": _NET_OUT,
    "webbrowser.open": _NET_OUT,
    "socket.socket.bind": _SERVE,
    "socket.socket.listen": _SERVE,
    "http.server.HTTPServer": _SERVE,
    "http.server.ThreadingHTTPServer": _SERVE,
    "socketserver.TCPServer": _SERVE,
    "socketserver.ThreadingTCPServer": _SERVE,
    "uvicorn.run": _SERVE,
    "flask.Flask.run": _SERVE,
    "aiohttp.web.run_app": _SERVE,
    # processes
    **{f"subprocess.{f}": _PROC for f in _SUBPROCESS},
    "os.system": _PROC,
    "os.popen": _PROC,
    "os.startfile": _PROC,
    "os.fork": _PROC,
    "os.posix_spawn": _PROC,
    "os.posix_spawnp": _PROC,
    "pty.spawn": _PROC,
    "asyncio.create_subprocess_exec": _PROC,
    "asyncio.create_subprocess_shell": _PROC,
    "commands.getoutput": _PROC,
    # files
    "shutil.rmtree": _WRITE,
    "shutil.copy": _WRITE,
    "shutil.copy2": _WRITE,
    "shutil.copyfile": _WRITE,
    "shutil.copytree": _WRITE,
    "shutil.move": _WRITE,
    "shutil.unpack_archive": _WRITE,
    "shutil.make_archive": _WRITE,
    "os.remove": _WRITE,
    "os.unlink": _WRITE,
    "os.rmdir": _WRITE,
    "os.removedirs": _WRITE,
    "os.rename": _WRITE,
    "os.renames": _WRITE,
    "os.replace": _WRITE,
    "os.mkdir": _WRITE,
    "os.makedirs": _WRITE,
    "os.chmod": _WRITE,
    "os.chown": _WRITE,
    "os.symlink": _WRITE,
    "os.link": _WRITE,
    "os.truncate": _WRITE,
    "pathlib.Path.write_text": _WRITE,
    "pathlib.Path.write_bytes": _WRITE,
    "pathlib.Path.unlink": _WRITE,
    "pathlib.Path.mkdir": _WRITE,
    "pathlib.Path.rmdir": _WRITE,
    "pathlib.Path.rename": _WRITE,
    "pathlib.Path.replace": _WRITE,
    "pathlib.Path.touch": _WRITE,
    "pathlib.Path.chmod": _WRITE,
    "pathlib.Path.symlink_to": _WRITE,
    "zipfile.ZipFile.extractall": _WRITE,
    "tarfile.TarFile.extractall": _WRITE,
    "pathlib.Path.read_text": _READ,
    "pathlib.Path.read_bytes": _READ,
    "pathlib.Path.open": _READ,
    "os.listdir": _READ,
    "os.scandir": _READ,
    "os.walk": _READ,
    "glob.glob": _READ,
    "glob.iglob": _READ,
    "pathlib.Path.glob": _READ,
    "pathlib.Path.rglob": _READ,
    "pathlib.Path.iterdir": _READ,
    "sqlite3.connect": (C.FS, "out", "opens a database file"),
    # environment
    "os.getenv": _ENV_IN,
    "os.environ.get": _ENV_IN,
    "os.environ.copy": _ENV_IN,
    "os.environ.items": _ENV_IN,
    "dotenv.load_dotenv": _ENV_IN,
    "dotenv.dotenv_values": _ENV_IN,
    "os.putenv": _ENV_OUT,
    "os.unsetenv": _ENV_OUT,
    "os.environ.update": _ENV_OUT,
    "os.environ.setdefault": _ENV_OUT,
    "os.environ.pop": _ENV_OUT,
    # code from data
    "importlib.import_module": (C.CODE, "in", "imports a module named at run time"),
    "marshal.loads": _LOAD,
    "pickle.loads": _LOAD,
    "pickle.load": _LOAD,
    "dill.loads": _LOAD,
    "dill.load": _LOAD,
    "yaml.load": _LOAD,
    "yaml.unsafe_load": _LOAD,
    "types.FunctionType": _CODE,
    "ctypes.CDLL": (C.CODE, "in", "loads native code"),
    "ctypes.cdll.LoadLibrary": (C.CODE, "in", "loads native code"),
    "ctypes.windll.LoadLibrary": (C.CODE, "in", "loads native code"),
    # user input
    "argparse.ArgumentParser.parse_args": (C.INPUT, "in", "reads command-line options"),
    "argparse.ArgumentParser.parse_known_args": (C.INPUT, "in", "reads command-line options"),
    "getpass.getpass": (C.INPUT, "in", "asks for a password"),
    "sys.stdin.read": _INPUT,
    "sys.stdin.readline": _INPUT,
    "sys.stdin.readlines": _INPUT,
    "fileinput.input": _INPUT,
}

# built-in functions, called by name
BUILTIN_CALLS: dict[str, Effect] = {
    "exec": _CODE,
    "eval": _CODE,
    "compile": _CODE,
    "__import__": (C.CODE, "in", "imports a module named at run time"),
    "input": _INPUT,
}

# names read as values, not called: sys.argv, os.environ["X"]
VALUES: dict[str, Effect] = {
    "sys.argv": (C.INPUT, "in", "reads command-line arguments"),
    "sys.stdin": _INPUT,
    "os.environ": _ENV_IN,
}


def lookup(dotted: str) -> Effect | None:
    """The effect of calling the outside API ``dotted``, if it has one."""
    return CALLS.get(dotted)


def open_mode(call: ast.Call) -> str | None:
    """The mode string of an ``open()`` call: None when it is not a plain literal."""
    mode: ast.expr | None = call.args[1] if len(call.args) > 1 else None
    for kw in call.keywords:
        if kw.arg == "mode":
            mode = kw.value
    if mode is None:
        return "r"
    if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
        return mode.value
    return None


def open_effect(call: ast.Call) -> Effect:
    mode = open_mode(call)
    if mode is None:
        return (C.FS, "out", "opens a file (mode decided at run time)")
    if any(ch in mode for ch in "wax+"):
        return _WRITE
    return _READ


def literal_arg(call: ast.Call) -> str | None:
    """The first argument when it is a short string literal, for the effect's detail."""
    if call.args and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str):
        text = call.args[0].value
        return text if len(text) <= 80 else text[:79] + "…"
    return None
