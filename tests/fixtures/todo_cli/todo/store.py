import json
import os


def default_path():
    return os.path.expanduser("~/.todo.json")


class Store:
    def __init__(self, path):
        self.path = path
        self.data = self._load()

    def _load(self):
        if not os.path.exists(self.path):
            return []
        with open(self.path) as f:
            return json.load(f)

    def _save(self):
        with open(self.path, "w") as f:
            json.dump(self.data, f)

    def add(self, text):
        self.data.append(text)
        self._save()

    def items(self):
        return list(self.data)
