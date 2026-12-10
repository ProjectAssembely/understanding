from understanding.adapters import LanguageAdapter, ParseResult, SourceFile


class DummyAdapter:
    language = "dummy"
    extensions = (".dm",)

    def handles(self, path: str) -> bool:
        return path.endswith(self.extensions)

    def parse(self, files: list[SourceFile]) -> ParseResult:
        return ParseResult()


def test_dummy_meets_protocol():
    adapter = DummyAdapter()
    assert isinstance(adapter, LanguageAdapter)
    assert adapter.handles("x.dm") and not adapter.handles("x.py")
