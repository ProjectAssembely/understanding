import subprocess as sp

from tricky.base import Handler
from tricky.util import helpers as h


class ShellHandler(Handler):
    def __init__(self):
        self.runner = Runner()

    def respond(self, data):
        cleaned = h.clean(data)
        return self.runner.run(cleaned)


class Runner:
    def run(self, cmd):
        return sp.run(cmd, check=True)


def dispatch(name, event):
    handler = HANDLERS[name]()
    method = getattr(handler, "handle")
    return method(event)


HANDLERS = {"shell": ShellHandler}


def run_shell(cmd):
    return Runner().run(cmd)
