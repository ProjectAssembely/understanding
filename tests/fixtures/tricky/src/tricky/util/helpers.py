import re


def clean(text):
    return _strip(re.sub(r"\s+", " ", text))


def _strip(text):
    def inner(t):
        return t.strip()

    return inner(text)
