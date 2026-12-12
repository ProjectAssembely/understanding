"""Safety layers on everything sent to an AI model.

Before a prompt leaves the machine:

* secrets in the repository's code (API keys, tokens, passwords, private keys, credentials in
  URLs) are replaced with a marker, so they are never sent to a model provider;
* invisible and direction-changing characters (zero-width spaces, bidi overrides: the
  "Trojan Source" trick) are made visible, so hidden text can neither steer the model nor be
  explained wrongly;
* text that imitates the tags the prompt wraps repository data in (``<code>``, ``</facts>`` ...)
  is defanged, so code can't close its data block early and pose as instructions.

All of it is plain text processing: nothing is sent anywhere and nothing is run.
"""

from __future__ import annotations

import re

MASK = "[secret removed]"

# well-known token shapes: (pattern, group to mask or 0 for the whole match)
_TOKENS: list[re.Pattern[str]] = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S),
    re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b"),  # AWS key ids
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"),  # GitHub tokens
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{40,}\b"),
    re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),  # GitLab
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}"),  # Anthropic
    re.compile(r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}"),  # OpenAI and similar
    re.compile(r"\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b"),  # Stripe
    re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),  # Slack
    re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),  # Google API keys
    re.compile(r"\bnpm_[A-Za-z0-9]{36}\b"),
    re.compile(r"\bpypi-[A-Za-z0-9_-]{50,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),  # JWTs
    re.compile(r"https://hooks\.slack\.com/services/[A-Za-z0-9/]+"),
    re.compile(r"https://discord(?:app)?\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]+"),
]

# a password in a URL: scheme://user:PASSWORD@host
_URL_CRED = re.compile(r"(\b[a-z][a-z0-9+.-]*://[^\s/:@'\"]+:)([^\s@/'\"]{3,})(@)", re.I)

# name = "value" where the name says it is a secret
_NAMED = re.compile(
    r"""(?ix)
    (\b[\w.-]*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key
        |private[_-]?key|client[_-]?secret|auth[_-]?key|credentials?)[\w.-]*["']?\s*[:=]\s*[rbuf]?)
    (["'])([^"'\n]{6,})(\2)
    """
)
# values that are clearly not secrets: placeholders, environment lookups, format templates
_HARMLESS = re.compile(
    r"^(?:<[^>]*>|\$\{?[\w.]+\}?|\{[\w.]*\}|%\(?\w*\)?s|x+|\*+|\.+|your[\w -]*|changeme"
    r"|example[\w-]*|dummy[\w-]*|test[\w-]*|none|null|true|false)$",
    re.I,
)

_INVISIBLE = re.compile("[​-‏‪-‮⁠-⁤⁦-⁩﻿­]")

_TAGS = ("repo_outline", "facts", "docstring", "code", "parts", "tour_so_far", "conversation")
_TAG = re.compile(r"<(/?)(" + "|".join(_TAGS) + r")\b([^>\n]*)>")


def redact(text: str) -> tuple[str, int]:
    """Secrets replaced with MASK; returns the text and how many were masked."""
    n = 0

    def whole(m: re.Match[str]) -> str:
        nonlocal n
        n += 1
        return MASK

    for p in _TOKENS:
        text = p.sub(whole, text)

    def url(m: re.Match[str]) -> str:
        nonlocal n
        n += 1
        return m.group(1) + MASK + m.group(3)

    text = _URL_CRED.sub(url, text)

    def named(m: re.Match[str]) -> str:
        nonlocal n
        value = m.group(3)
        if value == MASK or _HARMLESS.match(value.strip()) or " " in value.strip():
            return m.group(0)
        n += 1
        return f"{m.group(1)}{m.group(2)}{MASK}{m.group(4)}"

    text = _NAMED.sub(named, text)
    return text, n


def reveal_invisible(text: str) -> str:
    """Hidden and direction-changing characters shown as their code point, e.g. <U+202E>."""
    return _INVISIBLE.sub(lambda m: f"<U+{ord(m.group(0)):04X}>", text)


def defang_tags(text: str) -> str:
    """Every look-alike of the prompt's data tags made harmless (its < becomes a look-alike)."""
    return _TAG.sub(lambda m: "‹" + m.group(0)[1:], text)


def defang_inline_tags(text: str) -> str:
    """For a whole prompt: the prompt's own tags stand alone on their lines; any other copy of
    them (inside code or text from the repository) is defanged."""
    out = []
    for line in text.split("\n"):
        stripped = line.strip()
        if _TAG.fullmatch(stripped) and stripped == line and not _TAG.match(stripped).group(3):
            out.append(line)
        else:
            out.append(defang_tags(line))
    return "\n".join(out)


def outgoing(text: str) -> str:
    """Everything above, for repository-derived text about to be sent to a model."""
    text, _ = redact(text)
    return defang_inline_tags(reveal_invisible(text))
