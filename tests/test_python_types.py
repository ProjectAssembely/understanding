"""Type tracking in the Python adapter: which method a call on a typed value names."""

import textwrap

from understanding.adapters.base import SourceFile
from understanding.adapters.python import _Project


def calls(*files: tuple[str, str]) -> dict[str, str | None]:
    """Map each call's text (``obj.meth``) to what it resolved to; last one wins."""
    proj = _Project([SourceFile(p, textwrap.dedent(src).encode(), "x") for p, src in files])
    proj.run()
    return {expr: target for _, _, _, expr, target in proj.call_log}


def test_return_annotation_types_the_result():
    got = calls(
        (
            "m.py",
            """
            class Conn:
                def send(self): ...
            def connect() -> "Conn":
                return Conn()
            def main():
                c = connect()
                c.send()
            """,
        )
    )
    assert got["c.send"] == "m:Conn.send"


def test_method_return_type_and_optional():
    got = calls(
        (
            "m.py",
            """
            from typing import Optional
            class Adapter:
                def send(self): ...
            class Session:
                def get_adapter(self) -> Optional[Adapter]: ...
                def run(self):
                    a = self.get_adapter()
                    a.send()
            """,
        )
    )
    assert got["a.send"] == "m:Adapter.send"


def test_attribute_from_annotated_parameter_and_class_annotation():
    got = calls(
        (
            "m.py",
            """
            class Store:
                def save(self): ...
            class Service:
                cache: Store
                def __init__(self, store: Store):
                    self.store = store
                def go(self):
                    self.store.save()
                    self.cache.save()
            """,
        )
    )
    assert got["self.store.save"] == "m:Store.save"
    assert got["self.cache.save"] == "m:Store.save"


def test_class_held_in_an_attribute_is_called_to_make_an_instance():
    got = calls(
        (
            "m.py",
            """
            class Response: ...
            class App:
                response_class: type[Response] = Response
                config_class = Response
                def make(self):
                    self.response_class()
                    self.config_class()
            """,
        )
    )
    assert got["self.response_class"] == "m:Response"
    assert got["self.config_class"] == "m:Response"


def test_module_variable_imported_from_another_module():
    got = calls(
        ("pkg/__init__.py", ""),
        ("pkg/manager.py", "class Manager:\n    def load(self): ...\n"),
        ("pkg/registry.py", "from .manager import Manager\nmanager = Manager()\n"),
        ("pkg/use.py", "from .registry import manager\ndef f():\n    manager.load()\n"),
    )
    assert got["manager.load"] == "pkg.manager:Manager.load"


def test_list_element_type_in_a_for_loop():
    got = calls(
        (
            "m.py",
            """
            class Tag:
                def check(self): ...
            class Tagger:
                def __init__(self):
                    self.order: list[Tag] = []
                def run(self):
                    for tag in self.order:
                        tag.check()
            """,
        )
    )
    assert got["tag.check"] == "m:Tag.check"


def test_methods_of_builtin_values_are_marked_builtin():
    got = calls(
        (
            "m.py",
            """
            def f(name: str, items: list[str], **kwargs):
                parts = name.split(",")
                first, rest = parts[0].strip(), parts[1:]
                rest.append(first.lower())
                kwargs.pop("x")
                ", ".join(items)
                f"{name}".upper()
            """,
        )
    )
    for expr in (
        "name.split",
        "parts[0].strip",
        "rest.append",
        "first.lower",
        "kwargs.pop",
        "', '.join",
        "f'{name}'.upper",
    ):
        assert got[expr] == "builtin", expr


def test_str_subclass_inherits_builtin_methods():
    got = calls(("m.py", "class Color(str):\n    def mix(self):\n        return self.split()\n"))
    assert got["self.split"] == "builtin"


def test_types_assigned_on_only_some_paths_are_unknown():
    got = calls(
        (
            "m.py",
            """
            from io import StringIO
            class Foo:
                def go(self): ...
            def f(out=None):
                if out is None:
                    out = StringIO()
                out.write("x")
                y = Foo()
                try:
                    pass
                except ValueError:
                    y = None
                y.go()
            """,
        )
    )
    assert got["out.write"] is None
    assert got["y.go"] is None


def test_attribute_with_conflicting_types_is_unknown():
    got = calls(
        (
            "m.py",
            """
            class A:
                def run(self): ...
            class B:
                def run(self): ...
            class Pool:
                def __init__(self, fast: bool):
                    if fast:
                        self.impl = A()
                    else:
                        self.impl = B()
                def go(self):
                    self.impl.run()
            """,
        )
    )
    assert got["self.impl.run"] is None


def test_attribute_in_a_chain_is_not_guessed_on_an_outside_base():
    got = calls(
        (
            "m.py",
            """
            from werkzeug.wrappers import Request as BaseRequest
            class Request(BaseRequest): ...
            def f(request: Request):
                request.form.getlist("k")
            """,
        )
    )
    assert got["request.form.getlist"] is None


def test_abstract_annotations_are_not_types():
    got = calls(
        (
            "m.py",
            """
            from collections.abc import MutableMapping
            def f(env: MutableMapping[str, str]):
                env.get("x")
            """,
        )
    )
    assert got["env.get"] is None


def test_a_name_holding_a_method_calls_that_method():
    got = calls(
        (
            "m.py",
            """
            class Table:
                def add_row(self): ...
                @classmethod
                def make(cls):
                    t = cls()
                    add = t.add_row
                    add()
                    return t
            def main(flag):
                t = Table()
                add = t.add_row
                if flag:
                    add = print
                add()
            """,
        )
    )
    assert got["cls"] == "m:Table"  # cls() in a classmethod makes an instance
    # in make() the name holds Table.add_row; in main() it may hold print instead: unknown
    proj_calls = calls(
        ("m.py", "class T:\n    def a(self): ...\ndef f():\n    g = T().a\n    g()\n")
    )
    assert proj_calls["g"] == "m:T.a"
    assert got["add"] is None


def test_module_code_under_a_main_guard_is_typed():
    got = calls(
        (
            "m.py",
            """
            class Table:
                def add_column(self): ...
            if __name__ == "__main__":
                table = Table()
                table.add_column()
            """,
        )
    )
    assert got["table.add_column"] == "m:Table.add_column"


def test_objects_own_methods_are_builtin_unless_an_outside_base_may_define_them():
    got = calls(
        (
            "m.py",
            """
            import thing
            class Style:
                def copy(self):
                    return self.__new__(Style)
            class Other(thing.Base):
                def copy(self):
                    return self.__reduce__()
            """,
        )
    )
    assert got["self.__new__"] == "builtin"
    assert got["self.__reduce__"] != "builtin"


def test_a_name_imported_two_ways_is_unknown_unless_both_agree():
    got = calls(
        ("pkg/__init__.py", ""),
        ("pkg/fast.py", "class Bar:\n    def go(self): ...\n    def size(self): ...\n"),
        (
            "pkg/slow.py",
            "from pkg.fast import Bar as Base\nclass Bar(Base):\n    def go(self): ...\n",
        ),
        (
            "pkg/pick.py",
            """
            try:
                from pkg.fast import Bar
            except ImportError:
                from pkg.slow import Bar
            """,
        ),
        (
            "pkg/use.py",
            """
            from pkg.pick import Bar
            class Mine(Bar):
                def run(self):
                    super().go()
                    self.size()
            """,
        ),
    )
    assert got["super().go"] is None  # fast.Bar.go or slow.Bar.go, chosen at run time
    assert got["self.size"] == "pkg.fast:Bar.size"  # both choices inherit the same one


def test_except_as_types_the_error():
    got = calls(
        (
            "m.py",
            """
            class Bad(Exception):
                def details(self): ...
            def main():
                try:
                    pass
                except Bad as err:
                    err.details()
            """,
        )
    )
    assert got["err.details"] == "m:Bad.details"


def test_datetime_chains_and_generic_returns():
    got = calls(
        (
            "m.py",
            """
            import datetime as dt
            import typing
            D = typing.TypeVar("D")
            class Field(typing.Generic[D]):
                def load(self, v) -> D: ...
            class When(Field[dt.datetime]):
                def load(self, v) -> dt.datetime:
                    ret = super().load(v)
                    return ret.astimezone(None).replace(tzinfo=None)
            """,
        )
    )
    assert got["ret.astimezone(None).replace"] == "ext:datetime.datetime.replace"


def test_held_instance_call_and_held_builtin_type():
    got = calls(
        (
            "m.py",
            """
            class Length:
                def __call__(self, v): ...
            class Schema:
                dict_class = dict
                def __init__(self):
                    self.check = Length()
                def load(self, v):
                    self.check(v)
                    return self.dict_class()
            """,
        )
    )
    assert got["self.check"] == "m:Length.__call__"
    assert got["self.dict_class"] == "builtin"


def test_isinstance_narrows_inside_the_branch_only():
    got = calls(
        (
            "m.py",
            """
            class Tree:
                def walk(self): ...
            class Leaf:
                def value(self): ...
            def visit(node, items):
                if isinstance(node, Tree):
                    node.walk()
                elif isinstance(node, Leaf):
                    node.value()
                if isinstance(items, (list, tuple)):
                    items.index(0)
                node.after()
            """,
        )
    )
    assert got["node.walk"] == "m:Tree.walk"
    assert got["node.value"] == "m:Leaf.value"
    assert got["items.index"] == "builtin"
    assert got["node.after"] is None  # outside the branch the type is not known


def test_isinstance_guard_narrows_what_follows():
    src = """
    class Tree:
        def walk(self): ...
    def visit(node):
        if not isinstance(node, Tree):
            raise TypeError(node)
        node.walk()
    def keep(node):
        if not isinstance(node, Tree):
            print("not a tree")
        node.walk()
    """
    proj = _Project([SourceFile("m.py", textwrap.dedent(src).encode(), "x")])
    proj.run()
    walks = [(line, t) for _, line, _, e, t in proj.call_log if e == "node.walk"]
    assert walks == [(7, "m:Tree.walk"), (11, None)]  # only an early exit narrows what follows


def test_argparse_groups_and_subcommands_are_typed():
    got = calls(
        (
            "m.py",
            """
            import argparse
            def build():
                parser = argparse.ArgumentParser()
                group = parser.add_argument_group("Formatting")
                group.add_argument("-x")
                both = group.add_mutually_exclusive_group()
                both.add_argument("-y")
                sub = parser.add_subparsers()
                run = sub.add_parser("run")
                run.add_argument("--fast")
            """,
        )
    )
    assert got["group.add_argument"] == "ext:argparse._ArgumentGroup.add_argument"
    assert got["both.add_argument"] == "ext:argparse._MutuallyExclusiveGroup.add_argument"
    assert got["sub.add_parser"] == "ext:argparse._SubParsersAction.add_parser"
    assert got["run.add_argument"] == "ext:argparse.ArgumentParser.add_argument"


def test_dunder_attributes_hold_builtin_values():
    got = calls(
        (
            "m.py",
            """
            def flags(cls):
                for base in cls.__bases__:
                    base.__dict__.get("x")
                cls.__name__.lower()
            """,
        )
    )
    assert got["base.__dict__.get"] == "builtin"
    assert got["cls.__name__.lower"] == "builtin"


def test_mixin_calls_its_partner_class_and_shared_bases():
    got = calls(
        (
            "m.py",
            """
            class NameMixin:
                def name(self):
                    return self.first_item()
            class TokenList:
                def first_item(self): ...
            class Identifier(NameMixin, TokenList): ...
            class Function(NameMixin, TokenList): ...
            def names(tokens):
                for t in tokens:
                    if isinstance(t, (Identifier, Function)):
                        t.name()
            """,
        )
    )
    assert got["self.first_item"] == "m:TokenList.first_item"
    assert got["t.name"] == "m:NameMixin.name"


def test_mixin_partner_left_unknown_when_partners_differ():
    got = calls(
        (
            "m.py",
            """
            class Mixin:
                def run(self):
                    return self.step()
            class A:
                def step(self): ...
            class B:
                def step(self): ...
            class One(Mixin, A): ...
            class Two(Mixin, B): ...
            """,
        )
    )
    assert got["self.step"] is None


def test_with_on_a_class_whose_enter_returns_self():
    got = calls(
        (
            "m.py",
            """
            class Session:
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    self.close()
                def close(self): ...
                def request(self): ...
            class Pooled(Session):
                def fetch(self): ...
            def main():
                with Session() as s:
                    s.request()
                with Pooled() as p:
                    p.fetch()
            """,
        )
    )
    assert got["s.request"] == "m:Session.request"
    assert got["p.fetch"] == "m:Pooled.fetch"


def test_with_on_an_enter_that_may_return_something_else_stays_unnamed():
    got = calls(
        (
            "m.py",
            """
            class Lock:
                def __enter__(self):
                    if self.ready:
                        return self
                    return None
                def acquire(self): ...
            def main():
                with Lock() as k:
                    k.acquire()
            """,
        )
    )
    assert got["k.acquire"] is None
