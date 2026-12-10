import argparse
import sys

from todo.store import Store, default_path


def build_parser():
    parser = argparse.ArgumentParser(prog="todo")
    parser.add_argument("command", choices=["add", "list"])
    parser.add_argument("text", nargs="?")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    store = Store(default_path())
    if args.command == "add":
        store.add(args.text)
    else:
        for item in store.items():
            print(item)
    sys.exit(0)
