"""What a repo says it is for, read from its manifest and README."""

from understanding.about import about

README = """<p align="center"><img src="logo.png"></p>

# Widget

[![CI](https://x/badge.svg)](https://x) [![PyPI](https://y/badge.svg)](https://y)

Quick start · Docs · Demo · Community

**Widget** turns [CSV files](https://example.com) into tidy charts, with no setup at all.

## Install

```sh
pip install widget
```
"""


def test_readme_opening_skips_badges_navigation_and_markup() -> None:
    got = about({"README.md": README})
    assert got["readme"] == "Widget turns CSV files into tidy charts, with no setup at all."
    assert got["readme_path"] == "README.md"


def test_manifest_description_and_top_level_readme_win() -> None:
    texts = {
        "pyproject.toml": '[project]\nname = "w"\ndescription = "Charts from CSV."\n',
        "docs/README.md": "A long paragraph about the docs folder that should not be used here.",
        "README.md": README,
    }
    got = about(texts)
    assert got["description"] == "Charts from CSV."
    assert got["readme_path"] == "README.md"
    assert about({"package.json": '{"description": "A fetch polyfill."}'}) == {
        "description": "A fetch polyfill."
    }


def test_nothing_to_say() -> None:
    assert about({"README.md": "# Title\n\n- a list\n- only\n"}) == {}
