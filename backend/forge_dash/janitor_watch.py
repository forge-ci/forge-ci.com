"""Host janitor warnings and heartbeat (janitor record version 1).

The janitor daemon on a runner host lists what needs attention. The metrics agent forwards
that list; this module keeps one entry per (host, kind, id) and judges the heartbeat, because
a dead daemon cannot report itself. Unknown kinds, states and fields are kept. A bad value
reads as unknown (``None``) and never fails the sample. History is process-local.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from enum import Enum
from typing import TYPE_CHECKING, Annotated, ClassVar, Final, Literal, cast, final

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    ValidationError,
    ValidatorFunctionWrapHandler,
    WrapValidator,
    model_validator,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

SILENT_AFTER_S: Final = 300.0
RETENTION_S: Final = 7 * 86_400.0


@dataclass(frozen=True, slots=True)
class WatchLimits:
    max_entries: int = 200
    max_exceptions: int = 20
    max_extra: int = 8


WATCH_LIMITS = WatchLimits()

_CLOCK_SKEW_S: Final = 60.0
SILENT_KIND: Final = "janitor_silent"


class EntryStatus(Enum):
    OPEN = "open"
    HEALED = "healed"
    ENDED = "ended"


class HostState(Enum):
    REPORTING = "reporting"
    SILENT = "silent"
    OFF = "off"
    UNKNOWN = "unknown"


def _text_of(limit: int) -> BeforeValidator:
    def clean(value: object) -> str | None:
        text = value.strip()[:limit] if isinstance(value, str) else ""
        return text or None

    return BeforeValidator(clean)


def _number(value: object, lo: float, hi: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) and lo <= value <= hi else None


def _epoch(value: object) -> float | None:
    return _number(value, 1.0, float(2**40))


def _count(value: object) -> int | None:
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


_Text = Annotated[str | None, _text_of(120)]
_Epoch = Annotated[float | None, BeforeValidator(_epoch)]
_Count = Annotated[int | None, BeforeValidator(_count)]


def _scalar_text(value: object) -> str | None:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (str, int, float)):
        return str(value)[:64]
    return None


def _keep_unknown(raw: object, known: frozenset[str]) -> object:
    """Move keys this server does not know into ``extra``, so they are shown, not refused."""
    if not isinstance(raw, dict):
        return raw
    fields = cast("dict[str, object]", raw)
    out = {key: value for key, value in fields.items() if key in known and key != "extra"}
    old = fields.get("extra")
    unknown = dict(cast("dict[str, object]", old)) if isinstance(old, dict) else {}
    unknown.update({key: value for key, value in fields.items() if key not in known})
    extra: dict[str, str] = {}
    for key, value in sorted(unknown.items()):
        text = _scalar_text(value)
        if text is not None and len(extra) < WATCH_LIMITS.max_extra:
            extra[key[:64]] = text
    out["extra"] = extra
    return out


def _is_row(item: object, model: type[BaseModel]) -> bool:
    return isinstance(item, (dict, model))


class _Record(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(
        extra="ignore", frozen=True, json_schema_serialization_defaults_required=True
    )


def _kind(value: object) -> str:
    return _scalar_text(value) or "unknown"


def _ident(value: object) -> str:
    return _scalar_text(value) or "unidentified"


class JanitorCondition(_Record):
    """One thing that needs attention. ``id`` and ``owner`` are neutral names."""

    kind: Annotated[str, BeforeValidator(_kind)] = "unknown"
    id: Annotated[str, BeforeValidator(_ident)] = "unidentified"
    owner: _Text = None
    state: _Text = None
    since: _Epoch = None
    last_change_at: _Epoch = None
    created_at: _Epoch = None
    last_used_at: _Epoch = None
    size_bytes: _Count = None
    action: _Text = None
    result: _Text = None
    # Set by a later directive step; nothing acts on it here.
    directive_id: _Text = None
    extra: dict[str, str] = {}

    @model_validator(mode="before")
    @classmethod
    def _unknown_fields(cls, value: object) -> object:
        return _keep_unknown(value, frozenset(cls.model_fields))


class JanitorException(_Record):
    """A dated exception to a host constraint."""

    id: _Text = None
    scope: _Text = None
    reason: _Text = None
    ends_at: _Epoch = None
    extensions: _Count = None


class JanitorReport(_Record):
    version: Literal[1]
    observed_at: Annotated[float, BeforeValidator(_epoch)]
    last_pass_at: _Epoch = None
    omitted_conditions: int = 0
    # ``None`` is "the list could not be read": it ends nothing.
    conditions: list[JanitorCondition] | None = None
    exceptions: list[JanitorException] | None = None
    extra: dict[str, str] = {}

    @model_validator(mode="before")
    @classmethod
    def _bounded(cls, value: object) -> object:
        kept = _keep_unknown(value, frozenset(cls.model_fields))
        if not isinstance(kept, dict):
            return kept
        out = dict(cast("dict[str, object]", kept))
        omitted = _count(out.get("omitted_conditions")) or 0
        conditions = out.get("conditions")
        if isinstance(conditions, list):
            items = cast("list[object]", conditions)
            kept_items = [item for item in items if _is_row(item, JanitorCondition)][
                : WATCH_LIMITS.max_entries
            ]
            out["conditions"] = kept_items
            omitted += len(items) - len(kept_items)
        else:
            out["conditions"] = None
        out["omitted_conditions"] = omitted
        exceptions = out.get("exceptions")
        if isinstance(exceptions, list):
            listed = cast("list[object]", exceptions)
            rows = [item for item in listed if _is_row(item, JanitorException)]
            out["exceptions"] = rows[: WATCH_LIMITS.max_exceptions]
        else:
            out["exceptions"] = None
        return out


def _drop_unreadable(value: object, handler: ValidatorFunctionWrapHandler) -> object:
    try:
        return cast("object", handler(value))
    except ValidationError:
        return None


# The type for the ingest sample: a report this server cannot read is left out of it.
OptionalJanitorReport = Annotated[JanitorReport | None, WrapValidator(_drop_unreadable)]


class JanitorConditionView(JanitorCondition):
    status: EntryStatus
    closed_at: float | None
    # Listed by the host's newest report; false means this is the last known state.
    current: bool


class JanitorHostView(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    host: str
    label: str
    status: HostState
    last_pass_at: float | None
    # The host's newest sample of any kind; None when none arrived since the server started.
    last_contact_at: float | None
    # False: the newest report does not show the whole list, so empty is not "none".
    conditions_known: bool
    omitted_conditions: int
    exceptions: list[JanitorException] | None
    extra: dict[str, str]
    conditions: list[JanitorConditionView]


class JanitorSummary(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    now: float
    open_conditions: int
    hosts: list[JanitorHostView]


@dataclass(slots=True)
class _Entry:
    condition: JanitorCondition
    status: EntryStatus
    since: float | None
    closed_at: float | None
    seen_at: float
    seen_pass: float | None
    current: bool = True


@dataclass(slots=True)
class _Host:
    contact_since: float | None = None
    last_sample_at: float | None = None
    report: JanitorReport | None = None
    first_report_at: float | None = None
    last_pass_at: float | None = None
    entries: dict[tuple[str, str], _Entry] = field(default_factory=dict[tuple[str, str], _Entry])


def _in_contact(host: _Host, now: float) -> bool:
    return host.last_sample_at is not None and now - host.last_sample_at <= SILENT_AFTER_S


def _state(host: _Host, now: float, *, off: bool) -> HostState:
    in_contact = _in_contact(host, now)
    if off and not in_contact:
        return HostState.OFF
    if host.first_report_at is None:
        return HostState.UNKNOWN
    if host.last_pass_at is not None and now - host.last_pass_at <= SILENT_AFTER_S:
        return HostState.REPORTING
    # A host that just came back gets the same time to make its first pass.
    since = host.last_pass_at or host.first_report_at
    if in_contact and host.contact_since is not None:
        since = max(since, host.contact_since)
    return HostState.SILENT if now - since > SILENT_AFTER_S else HostState.UNKNOWN


def _closed_status(condition: JanitorCondition) -> EntryStatus:
    if condition.state != "solved":
        return EntryStatus.OPEN
    return EntryStatus.HEALED if condition.action is not None else EntryStatus.ENDED


@final
class JanitorStore:
    def __init__(self) -> None:
        self._hosts: dict[str, _Host] = {}

    def ingest(
        self, host_id: str, report: JanitorReport | None, off: frozenset[str], now: float
    ) -> None:
        """Call for every sample: contact and silence are judged even without a report."""
        host = self._hosts.setdefault(host_id, _Host())
        if not _in_contact(host, now):
            host.contact_since = now
        host.last_sample_at = now
        if report is not None:
            self._record(host, report, now)
        self._sweep(off, now)

    def _record(self, host: _Host, report: JanitorReport, now: float) -> None:
        host.report = report
        if host.first_report_at is None:
            host.first_report_at = now
        passed = report.last_pass_at
        if passed is not None:
            passed = min(passed, now + _CLOCK_SKEW_S)
            host.last_pass_at = max(passed, host.last_pass_at or passed)
        listed: set[tuple[str, str]] = set()
        for condition in report.conditions or ():
            key = (condition.kind, condition.id)
            if key[0] == SILENT_KIND:
                continue  # Only this server judges silence.
            listed.add(key)
            self._upsert(host, key, condition, passed, now)
        complete = report.conditions is not None and report.omitted_conditions == 0
        for key, entry in host.entries.items():
            if key in listed or key[0] == SILENT_KIND:
                continue
            entry.current = False
            # Absent from a later complete pass means gone. A stale file proves nothing.
            later = passed is not None and (entry.seen_pass is None or passed > entry.seen_pass)
            if complete and later and entry.status is EntryStatus.OPEN:
                entry.status, entry.closed_at = EntryStatus.ENDED, now

    def _upsert(
        self,
        host: _Host,
        key: tuple[str, str],
        condition: JanitorCondition,
        passed: float | None,
        now: float,
    ) -> None:
        status = _closed_status(condition)
        old = host.entries.get(key)
        since = condition.since
        closed_at = None if status is EntryStatus.OPEN else now
        if old is not None:
            if old.status is EntryStatus.OPEN and old.since is not None:
                since = old.since if since is None else min(old.since, since)
            if status is not EntryStatus.OPEN and old.status is not EntryStatus.OPEN:
                closed_at, since = old.closed_at, old.since
        host.entries[key] = _Entry(condition, status, since, closed_at, now, passed)

    def _sweep(self, off: frozenset[str], now: float) -> None:
        for host_id, host in self._hosts.items():
            self._judge_silence(host, _state(host, now, off=host_id in off), now)
            self._prune(host, now)

    def _judge_silence(self, host: _Host, state: HostState, now: float) -> None:
        key = (SILENT_KIND, "janitor")
        entry = host.entries.get(key)
        if state is HostState.SILENT and (entry is None or entry.status is not EntryStatus.OPEN):
            since = host.last_pass_at or host.first_report_at
            condition = JanitorCondition(kind=SILENT_KIND, id="janitor", since=since)
            host.entries[key] = _Entry(condition, EntryStatus.OPEN, since, None, now, None)
        elif (
            state in {HostState.REPORTING, HostState.OFF}
            and entry is not None
            and entry.status is EntryStatus.OPEN
        ):
            entry.status, entry.closed_at, entry.current = EntryStatus.ENDED, now, False

    def _prune(self, host: _Host, now: float) -> None:
        expired = [
            key
            for key, entry in host.entries.items()
            if entry.closed_at is not None and now - entry.closed_at > RETENTION_S
        ]
        for key in expired:
            del host.entries[key]
        excess = len(host.entries) - WATCH_LIMITS.max_entries
        if excess > 0:
            # Closed ones go first, then those the host has not listed for longest.
            oldest = sorted(
                host.entries,
                key=lambda k: (
                    host.entries[k].status is EntryStatus.OPEN,
                    host.entries[k].seen_at,
                ),
            )
            for key in oldest[:excess]:
                del host.entries[key]

    def summary(
        self, hosts: Sequence[tuple[str, str]], off: frozenset[str], now: float
    ) -> JanitorSummary:
        self._sweep(off, now)
        views = [
            self._view(host_id, label, self._hosts.get(host_id, _Host()), now, off=host_id in off)
            for host_id, label in hosts
        ]
        total = sum(c.status is EntryStatus.OPEN for view in views for c in view.conditions)
        return JanitorSummary(now=now, open_conditions=total, hosts=views)

    def _view(
        self, host_id: str, label: str, host: _Host, now: float, *, off: bool
    ) -> JanitorHostView:
        state = _state(host, now, off=off)
        order: dict[EntryStatus, int] = {
            EntryStatus.OPEN: 0,
            EntryStatus.HEALED: 1,
            EntryStatus.ENDED: 2,
        }
        entries = sorted(
            host.entries.values(),
            key=lambda e: (
                order[e.status],
                e.since or e.seen_at if e.closed_at is None else -e.closed_at,
            ),
        )
        conditions = [
            JanitorConditionView.model_validate(
                {
                    **entry.condition.model_dump(),
                    "since": entry.since,
                    "status": entry.status,
                    "closed_at": entry.closed_at,
                    "current": entry.current
                    and (state is HostState.REPORTING or entry.condition.kind == SILENT_KIND),
                }
            )
            for entry in entries
        ]
        report = host.report
        return JanitorHostView(
            host=host_id,
            label=label,
            status=state,
            last_pass_at=host.last_pass_at,
            last_contact_at=host.last_sample_at,
            conditions_known=(
                report is not None
                and report.conditions is not None
                and report.omitted_conditions == 0
            ),
            omitted_conditions=0 if report is None else report.omitted_conditions,
            exceptions=None if report is None else report.exceptions,
            extra={} if report is None else report.extra,
            conditions=conditions,
        )
