from collections.abc import MutableMapping
from typing import Any

from .compat import clock, dumps, json, urlparse


class Base:
    def __init__(self, name):
        self.name = name


class Store(Base, MutableMapping):
    def __init__(self, name, data=None):
        super().__init__(name)
        self._d = {}
        self.update(data or {})
        self.created = clock()

    def __getitem__(self, k):
        return self._d[k]

    def __setitem__(self, k, v):
        self._d[k] = v

    def __delitem__(self, k):
        del self._d[k]

    def __iter__(self):
        return iter(self._d)

    def __len__(self):
        return len(self._d)

    def host(self):
        return urlparse(self.name).netloc

    def dump(self):
        return dumps(dict(self))

    def to_json(self):
        return json.dumps(self._d)

    def snapshot(self):
        return self.__dict__.copy()

    def merge(self, other: Any):
        return other.keys()


class Typed(MutableMapping[str, int]):
    def show(self):
        return self.items()
