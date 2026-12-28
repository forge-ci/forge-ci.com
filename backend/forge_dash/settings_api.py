"""Authenticated BFF endpoints for the DB-backed Settings control pane (forge-ci.com#221)."""

import re
from enum import Enum
from http import HTTPStatus
from typing import TYPE_CHECKING, Annotated, ClassVar

import httpx2
from fastapi import Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationError

from forge_dash import _env
from forge_dash._env import EnvKey
from forge_dash.operating_hours import (
    HostOperatingHoursSummary,
    OperatingHoursEvaluation,
    ScheduleMode,
    ScheduleState,
    WakeMode,
)
from forge_dash.viewer import PRIVATE

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from fastapi import FastAPI
    from fastapi.params import Depends as DependsParam

    from forge_dash.browser_login import BrowserLogin
    from forge_dash.git_ops_pool import SignalPool
    from forge_dash.viewer import Viewer

_SIGNAL_TOKENS = TypeAdapter(dict[str, str])
_HOST_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
_HHMM_RE = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
_KEY_RE = re.compile(r"^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$")
_SECRET_SUBSTRINGS = ("token", "secret", "password", "key", "credential", "private")

http_client = httpx2.AsyncClient


class OperatingHoursUpdate(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    mode: ScheduleMode
    timezone: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)
    ] = "America/Los_Angeles"
    days_mask: int = Field(default=127, ge=1, le=127)
    drain_start_local: str | None = Field(default=None, pattern=_HHMM_RE.pattern)
    force_kill_local: str | None = Field(default=None, pattern=_HHMM_RE.pattern)
    resume_local: str | None = Field(default=None, pattern=_HHMM_RE.pattern)
    poweroff_on_drain: bool = True
    wake_mode: WakeMode = WakeMode.MANUAL
    alarm_on_missed_wake: bool = False
    override_until_ms: int | None = Field(default=None, gt=0)
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=512)]


class OperatingHoursRecord(HostOperatingHoursSummary):
    host: str
    updated_by: str | None = None
    updated_at_ms: int | None = None
    reason: str | None = None


class FleetSettingSpec(BaseModel):
    key: str
    category: str
    label: str
    description: str
    value_type: str
    default_value: object
    min: int | None = None
    max: int | None = None
    choices: list[object] | None = None


class FleetSettingEntry(BaseModel):
    key: str
    value: object
    revision: int
    updated_by: str
    updated_at_ms: int
    reason: str


class FleetSettingUpdate(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid")

    value: object
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=512)]


class SettingsAuditScope(Enum):
    OPERATING_HOURS = "operating_hours"
    FLEET_SETTING = "fleet_setting"


class SettingsAuditEntry(BaseModel):
    id: int
    scope: SettingsAuditScope
    target: str
    before: object = None
    after: object
    actor: str
    reason: str
    created_ms: int


class _UpstreamSettingsPayload(BaseModel):
    generated_at_ms: int = 0
    operating_hours: dict[str, OperatingHoursRecord] = Field(default_factory=dict)
    fleet_settings: dict[str, FleetSettingEntry] = Field(default_factory=dict)
    schema_specs: list[FleetSettingSpec] = Field(default_factory=list, alias="schema")


_AUDIT_LIST = TypeAdapter(list[SettingsAuditEntry])


class SettingsSnapshot(BaseModel):
    generated_at_ms: int
    can_write: bool
    hosts: list[str]
    operating_hours: dict[str, OperatingHoursRecord]
    fleet_settings: dict[str, FleetSettingEntry]
    schema_specs: list[FleetSettingSpec] = Field(default_factory=list)


def _default_record(
    host: str, *, default_timezone: str = "America/Los_Angeles"
) -> OperatingHoursRecord:
    return OperatingHoursRecord(
        host=host,
        mode=ScheduleMode.ALWAYS_ON,
        timezone=default_timezone,
        days_mask=127,
        poweroff_on_drain=True,
        wake_mode=WakeMode.MANUAL,
        alarm_on_missed_wake=False,
        revision=0,
        evaluation=OperatingHoursEvaluation(
            state=ScheduleState.ALWAYS_ON, is_non_24_7=False, override_active=False
        ),
    )


def _is_secret_key(key: str) -> bool:
    low = key.lower()
    return any(word in low for word in _SECRET_SUBSTRINGS)


def _check_upstream_status(status_code: int, bad_request_msg: str) -> None:
    if status_code == HTTPStatus.BAD_REQUEST:
        raise HTTPException(422, bad_request_msg)


def install_settings(  # noqa: C901, PLR0913, PLR0915
    app: "FastAPI",
    *,
    viewer: "Viewer",
    browser: "BrowserLogin",
    admin: "Sequence[DependsParam]",
    signal_url: str,
    host_ids_fn: "Callable[[], list[str]]",
    signal_pool: "SignalPool",
) -> None:
    base_url = signal_url.rstrip("/")
    raw_ops = _env.get(EnvKey.FORGE_OPERATOR_IDS, "")
    operators = {v.strip() for v in raw_ops.split(",") if v.strip()}
    tokens = _SIGNAL_TOKENS.validate_json(_env.get(EnvKey.FORGE_SIGNAL_OPERATOR_TOKENS, "{}"))

    def resolve_operator_actor(request: Request) -> str | None:
        v_actor = viewer.account(request)
        if v_actor and v_actor in operators and "forge-ci" in viewer.orgs(request):
            return v_actor
        if browser.signed_in(request) and browser.github is not None:
            owner_id = str(browser.github.customer_id)
            if owner_id in operators or owner_id in tokens:
                return owner_id
        return None

    def require_writer(request: Request, response: Response) -> tuple[str, str]:
        actor = resolve_operator_actor(request)
        if actor is None:
            raise HTTPException(403, "Forge CI operator role required.", PRIVATE)
        origin = f"{request.url.scheme}://{request.url.netloc}"
        if request.headers.get("origin") != origin:
            raise HTTPException(403, "Same-origin request required.", PRIVATE)
        token = tokens.get(actor)
        if not token:
            raise HTTPException(
                503, "No Signal operator credential is configured for this actor.", PRIVATE
            )
        response.headers.update(PRIVATE)
        return actor, token

    def any_reader_token(request: Request) -> str | None:
        actor = resolve_operator_actor(request)
        if actor and actor in tokens:
            return tokens[actor]
        return next(iter(tokens.values()), None)

    @app.get("/api/settings", dependencies=admin)
    async def get_settings(request: Request, response: Response) -> SettingsSnapshot:
        response.headers.update(PRIVATE)
        actor = resolve_operator_actor(request)
        can_write = actor is not None and actor in tokens
        hosts: list[str] = list(host_ids_fn())
        token = any_reader_token(request)

        raw_oh: dict[str, OperatingHoursRecord] = {}
        raw_fleet: dict[str, FleetSettingEntry] = {}
        specs: list[FleetSettingSpec] = []
        generated_at_ms = 0

        if token:
            try:
                async with http_client(
                    timeout=5, follow_redirects=False, trust_env=False
                ) as client:
                    upstream = await client.get(
                        f"{base_url}/v2/settings", headers={"Authorization": f"Bearer {token}"}
                    )
                    upstream.raise_for_status()
                    payload = _UpstreamSettingsPayload.model_validate(upstream.json())
                generated_at_ms = payload.generated_at_ms
                raw_oh.update(payload.operating_hours)
                raw_fleet.update(payload.fleet_settings)
                specs.extend(payload.schema_specs)
            except (httpx2.HTTPError, ValidationError, ValueError) as exc:
                raise HTTPException(502, "Signal settings unavailable.") from exc
        else:
            snap = await signal_pool.read()
            if snap is not None:
                for host_key, entry in snap.operating_hours.items():
                    raw_oh[host_key] = OperatingHoursRecord(
                        host=host_key,
                        mode=entry.mode,
                        timezone=entry.timezone,
                        days_mask=entry.days_mask,
                        drain_start_local=entry.drain_start_local,
                        force_kill_local=entry.force_kill_local,
                        resume_local=entry.resume_local,
                        poweroff_on_drain=entry.poweroff_on_drain,
                        wake_mode=entry.wake_mode,
                        alarm_on_missed_wake=entry.alarm_on_missed_wake,
                        override_until_ms=entry.override_until_ms,
                        revision=entry.revision,
                        evaluation=entry.evaluation,
                    )

        merged_oh: dict[str, OperatingHoursRecord] = {}
        default_tz = signal_pool.dashboard_settings().default_timezone
        all_hosts = list(dict.fromkeys([*hosts, *sorted(raw_oh.keys())]))
        for h in all_hosts:
            merged_oh[h] = raw_oh.get(h, _default_record(h, default_timezone=default_tz))
        return SettingsSnapshot(
            generated_at_ms=generated_at_ms,
            can_write=can_write,
            hosts=all_hosts,
            operating_hours=merged_oh,
            fleet_settings=raw_fleet,
            schema_specs=specs,
        )

    @app.put("/api/settings/operating-hours/{host}")
    async def put_operating_hours(
        host: str,
        update: OperatingHoursUpdate,
        auth: Annotated[tuple[str, str], Depends(require_writer)],
    ) -> OperatingHoursRecord:
        if not _HOST_RE.fullmatch(host):
            raise HTTPException(422, "Invalid host identifier.")
        if update.mode is ScheduleMode.SCHEDULED and (
            update.drain_start_local is None
            or update.force_kill_local is None
            or update.drain_start_local == update.force_kill_local
        ):
            raise HTTPException(
                422, "Scheduled mode requires distinct drain_start_local and force_kill_local."
            )
        _, token = auth
        try:
            async with http_client(timeout=5, follow_redirects=False, trust_env=False) as client:
                upstream = await client.put(
                    f"{base_url}/v2/settings/operating-hours/{host}",
                    headers={"Authorization": f"Bearer {token}"},
                    json=update.model_dump(mode="json", exclude_none=True),
                )
            _check_upstream_status(
                upstream.status_code, "Signal rejected the operating-hours configuration."
            )
            upstream.raise_for_status()
            record = OperatingHoursRecord.model_validate(upstream.json())
        except HTTPException:
            raise
        except (httpx2.HTTPError, ValidationError, ValueError) as exc:
            raise HTTPException(502, "Signal could not update operating hours.") from exc
        signal_pool.invalidate()
        return record

    @app.put("/api/settings/fleet/{key}")
    async def put_fleet_setting(
        key: str,
        update: FleetSettingUpdate,
        auth: Annotated[tuple[str, str], Depends(require_writer)],
    ) -> FleetSettingEntry:
        if not _KEY_RE.fullmatch(key) or _is_secret_key(key):
            raise HTTPException(422, "Unsupported or restricted setting key.")
        _, token = auth
        try:
            async with http_client(timeout=5, follow_redirects=False, trust_env=False) as client:
                upstream = await client.put(
                    f"{base_url}/v2/settings/fleet/{key}",
                    headers={"Authorization": f"Bearer {token}"},
                    json=update.model_dump(mode="json"),
                )
            _check_upstream_status(upstream.status_code, "Signal rejected the setting value.")
            upstream.raise_for_status()
            entry = FleetSettingEntry.model_validate(upstream.json())
        except HTTPException:
            raise
        except (httpx2.HTTPError, ValidationError, ValueError) as exc:
            raise HTTPException(502, "Signal could not update fleet setting.") from exc
        signal_pool.invalidate()
        return entry

    @app.get("/api/settings/audit", dependencies=admin)
    async def get_settings_audit(
        request: Request,
        response: Response,
        before: Annotated[int | None, Query(gt=0)] = None,
        limit: Annotated[int, Query(ge=1, le=200)] = 100,
    ) -> list[SettingsAuditEntry]:
        response.headers.update(PRIVATE)
        token = any_reader_token(request)
        if not token:
            return []
        params: list[str] = [f"limit={limit}"]
        if before is not None:
            params.append(f"before={before}")
        query = "&".join(params)
        try:
            async with http_client(timeout=5, follow_redirects=False, trust_env=False) as client:
                upstream = await client.get(
                    f"{base_url}/v2/settings/audit?{query}",
                    headers={"Authorization": f"Bearer {token}"},
                )
                upstream.raise_for_status()
                return _AUDIT_LIST.validate_python(upstream.json())
        except (httpx2.HTTPError, ValidationError, ValueError) as exc:
            raise HTTPException(502, "Signal settings audit unavailable.") from exc
