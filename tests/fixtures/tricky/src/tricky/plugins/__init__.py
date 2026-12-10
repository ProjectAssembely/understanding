import importlib


def load(name):
    module = importlib.import_module(f"tricky.plugins.{name}")
    return module.setup()
