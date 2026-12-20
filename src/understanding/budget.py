"""A cap on how much the model is asked, so explanations never eat a whole plan or bill.

Two windows are counted: this session (one `explain` run or one `serve` helper) and today
(every session on this computer, kept in a small file in the user's state folder). Each has a
cap on requests and on tokens; 0 means no cap. Answers served from the cache cost nothing and
are never counted, and tokens count as they are billed (a cache read is a tenth of a token).
Requests already running when a cap is hit are allowed to finish, so a run
with several workers can go a few requests over.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from understanding.explain import ExplainError, Provider, StopExplaining
from understanding.guard import outgoing

DEFAULTS = {"session_requests": 100, "session_tokens": 400_000}
DEFAULTS |= {"daily_requests": 300, "daily_tokens": 1_200_000}


class OverBudget(StopExplaining):
    """A usage cap was reached: stop asking the model, keep serving what is cached."""


def state_file() -> Path:
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    else:
        base = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    return base / "understanding" / "usage.json"


@dataclass
class Budget:
    session_requests: int = DEFAULTS["session_requests"]
    session_tokens: int = DEFAULTS["session_tokens"]
    daily_requests: int = DEFAULTS["daily_requests"]
    daily_tokens: int = DEFAULTS["daily_tokens"]
    path: Path | None = field(default_factory=state_file)  # None: don't keep a daily count
    used: dict[str, int] = field(default_factory=lambda: {"requests": 0, "tokens": 0})
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    # -- the daily count, shared by every session on this computer ----------------------------

    def _today(self) -> str:
        return dt.date.today().isoformat()

    def _read_days(self) -> dict[str, dict[str, int]]:
        if self.path is None:
            return {}
        try:
            days = json.loads(self.path.read_text("utf-8"))
            return days if isinstance(days, dict) else {}
        except (OSError, ValueError):
            return {}

    def today(self) -> dict[str, int]:
        if self.path is None:
            return dict(self.used)
        day = self._read_days().get(self._today()) or {}
        return {"requests": int(day.get("requests", 0)), "tokens": int(day.get("tokens", 0))}

    def _add_today(self, tokens: int) -> None:
        if self.path is None:
            return
        days = self._read_days()
        day = days.setdefault(self._today(), {"requests": 0, "tokens": 0})
        day["requests"] = int(day.get("requests", 0)) + 1
        day["tokens"] = int(day.get("tokens", 0)) + tokens
        keep = sorted(days)[-14:]  # two weeks is plenty
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps({k: days[k] for k in keep}), "utf-8")
        except OSError:
            pass  # a read-only home folder must not stop explanations

    # -- checks ---------------------------------------------------------------------------------

    def check(self) -> None:
        """Raise OverBudget if any cap is already reached."""
        day = self.today()
        used = self.used
        caps = [
            (used["requests"], self.session_requests, "requests this session", "--max-requests"),
            (used["tokens"], self.session_tokens, "tokens this session", "--max-tokens"),
            (day["requests"], self.daily_requests, "requests today", "--daily-requests"),
            (day["tokens"], self.daily_tokens, "tokens today", "--daily-tokens"),
        ]
        for used, cap, what, flag in caps:
            if cap and used >= cap:
                raise OverBudget(
                    f"usage cap reached: {used:,} of {cap:,} {what}. Answers already written "
                    f"still show. To allow more, restart with a higher {flag} (0 = no cap)."
                )

    def record(self, tokens: int) -> None:
        with self.lock:
            self.used["requests"] += 1
            self.used["tokens"] += tokens
            self._add_today(tokens)

    def snapshot(self) -> dict[str, Any]:
        return {
            "session": dict(self.used),
            "today": self.today(),
            "caps": {
                "session_requests": self.session_requests,
                "session_tokens": self.session_tokens,
                "daily_requests": self.daily_requests,
                "daily_tokens": self.daily_tokens,
            },
        }


class Budgeted(Provider):
    """Wraps a provider: checks the caps before each request and counts what it used."""

    def __init__(self, inner: Provider, budget: Budget) -> None:
        self.inner = inner
        self.budget = budget
        self.name = inner.name

    def complete(self, system: str, cached: str, prompt: str, schema: dict, level: str) -> dict:
        self.budget.check()
        # secrets masked, hidden characters shown, look-alike data tags defanged (guard.py)
        cached, prompt = outgoing(cached), outgoing(prompt)
        try:
            out = self.inner.complete(system, cached, prompt, schema, level)
        except ExplainError:
            # a failed request was still sent: count it, with a rough size
            self.budget.record((len(system) + len(cached) + len(prompt)) // 4)
            raise
        tokens = out.pop("_tokens", None)
        if not isinstance(tokens, int) or tokens <= 0:
            tokens = (len(system) + len(cached) + len(prompt) + len(json.dumps(out))) // 4
        self.budget.record(tokens)
        return out

    def caches(self, level: str) -> bool:
        return self.inner.caches(level)

    def complete_many(self, items: list[tuple]) -> list | None:
        self.budget.check()
        items = [(it[0], outgoing(it[1]), outgoing(it[2]), *it[3:]) for it in items]
        got = self.inner.complete_many(items)
        if got is None:
            return None
        for it, out in zip(items, got, strict=True):
            tokens = out.pop("_tokens", None) if isinstance(out, dict) else None
            if not isinstance(tokens, int) or tokens <= 0:
                tokens = sum(len(x) for x in it[:3]) // 4
            # a batch is billed at half price: count it that way against the cap
            self.budget.record(max(1, tokens // 2))
        return got
