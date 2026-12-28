"""Async HTTP client and TTL cache for the Forge CI Artifact Cache relay."""

from __future__ import annotations

import asyncio
import time
from enum import Enum
from http import HTTPStatus
from typing import TYPE_CHECKING, Annotated, ClassVar, cast, final
from urllib.parse import urlsplit

import httpx2
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, ValidationError

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

_DEFAULT_TIMEOUT_S = 5.0
_DEFAULT_CACHE_TTL_S = 10.0
_MAX_BODY_BYTES = 256 * 1024
_DEGRADED_SPOOL_PCT = 85.0

http_client = httpx2.AsyncClient


class ArtifactsClientError(RuntimeError):
    """Base error raised when an operator action against the artifact relay fails."""


class ArtifactsNotConfiguredError(ArtifactsClientError):
    """Raised when the artifact relay URL or admin token is not configured."""


class ArtifactsUpstreamError(ArtifactsClientError):
    """Raised when the artifact relay returns an error or cannot be reached."""


class ArtifactCacheCounters(BaseModel):
    uploads_started: int = 0
    uploads_completed: int = 0
    uploads_failed: int = 0
    stream_leases_granted: int = 0
    r2_redirects_granted: int = 0
    bytes_uploaded_total: int = 0
    bytes_streamed_total: int = 0
    r2_commit_errors: int = 0
    direct_r2_uploads_completed: int = 0
    direct_r2_bytes_uploaded: int = 0
    direct_r2_fallbacks_to_relay: int = 0


class ArtifactCacheAlert(BaseModel):
    code: str
    severity: str = "warning"
    message: str


class JanitorSweepResult(BaseModel):
    dry_run: bool = False
    r2_objects_scanned: int = 0
    r2_expired_deleted: int = 0
    r2_budget_evicted: int = 0
    spools_unlinked: int = 0
    r2_bytes_before: int | None = None
    r2_bytes_after: int | None = None
    r2_bytes_reclaimed: int | None = None
    duration_ms: int | None = None
    finished_at: float | str | None = None
    warnings: list[str] = Field(default_factory=list)


class ArtifactCacheServiceStatus(Enum):
    ONLINE = "online"
    DEGRADED = "degraded"
    UNCONFIGURED = "unconfigured"


class ArtifactCacheStatus(BaseModel):
    configured: bool
    reachable: bool
    error: str | None = None
    service_url: str | None = None
    status: ArtifactCacheServiceStatus
    uptime_secs: float | None = None
    active_entries: int | None = None
    active_stream_leases: int | None = None
    spool_bytes_live: int | None = None
    spool_disk_total_bytes: int | None = None
    spool_disk_used_bytes: int | None = None
    spool_disk_free_bytes: int | None = None
    spool_utilization_pct: float | None = None
    max_r2_bytes: int | None = None
    r2_bytes_used: int | None = None
    r2_ttl_secs: int | None = None
    process_rss_bytes: int | None = None
    counters: ArtifactCacheCounters | None = None
    last_janitor_sweep: JanitorSweepResult | None = None
    alerts: list[ArtifactCacheAlert] = Field(default_factory=list)
    fetched_at: float


def _normalize_service_url(raw: str) -> str:
    candidate = raw.strip().rstrip("/")
    if not candidate:
        return ""
    try:
        parsed = urlsplit(candidate)
        _ = parsed.port
    except ValueError:
        return ""
    if (
        parsed.scheme not in {"http", "https"}
        or parsed.hostname is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        return ""
    return candidate


def _as_int(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _as_float(value: object) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def _as_str(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _as_opt_bool(value: object) -> bool | None:
    return value if isinstance(value, bool) else None


def _as_finished_at(value: object) -> float | str | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _as_str_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    items = cast("list[object]", value)
    return [item.strip() for item in items if isinstance(item, str) and item.strip()]


_OptInt = Annotated[int | None, BeforeValidator(_as_int)]
_OptFloat = Annotated[float | None, BeforeValidator(_as_float)]
_OptStr = Annotated[str | None, BeforeValidator(_as_str)]
_OptBool = Annotated[bool | None, BeforeValidator(_as_opt_bool)]
_OptFinishedAt = Annotated[float | str | None, BeforeValidator(_as_finished_at)]
_StrList = Annotated[list[str], BeforeValidator(_as_str_list)]


class _BoundaryRecord(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="ignore", frozen=True)


def _non_empty_record[T: BaseModel](model: type[T]) -> BeforeValidator:
    def parse(value: object) -> T | None:
        if isinstance(value, model):
            return value
        if not isinstance(value, dict) or not value:
            return None
        return model.model_validate(value)

    return BeforeValidator(parse)


class _RawSpool(_BoundaryRecord):
    live_bytes: _OptInt = None
    disk_total_bytes: _OptInt = None
    disk_used_bytes: _OptInt = None
    disk_free_bytes: _OptInt = None
    utilization_pct: _OptFloat = None


class _RawR2(_BoundaryRecord):
    max_bytes: _OptInt = None
    used_bytes: _OptInt = None
    ttl_secs: _OptInt = None


class _RawProcess(_BoundaryRecord):
    rss_bytes: _OptInt = None


class _RawCounters(_BoundaryRecord):
    uploads_started: _OptInt = None
    uploads_completed: _OptInt = None
    uploads_failed: _OptInt = None
    stream_leases_granted: _OptInt = None
    r2_redirects_granted: _OptInt = None
    bytes_uploaded_total: _OptInt = None
    bytes_streamed_total: _OptInt = None
    r2_commit_errors: _OptInt = None
    direct_r2_uploads_completed: _OptInt = None
    direct_r2_bytes_uploaded: _OptInt = None
    direct_r2_fallbacks_to_relay: _OptInt = None

    def to_model(self) -> ArtifactCacheCounters:
        return ArtifactCacheCounters(
            uploads_started=self.uploads_started or 0,
            uploads_completed=self.uploads_completed or 0,
            uploads_failed=self.uploads_failed or 0,
            stream_leases_granted=self.stream_leases_granted or 0,
            r2_redirects_granted=self.r2_redirects_granted or 0,
            bytes_uploaded_total=self.bytes_uploaded_total or 0,
            bytes_streamed_total=self.bytes_streamed_total or 0,
            r2_commit_errors=self.r2_commit_errors or 0,
            direct_r2_uploads_completed=self.direct_r2_uploads_completed or 0,
            direct_r2_bytes_uploaded=self.direct_r2_bytes_uploaded or 0,
            direct_r2_fallbacks_to_relay=self.direct_r2_fallbacks_to_relay or 0,
        )


class _RawSweep(_BoundaryRecord):
    dry_run: _OptBool = None
    r2_objects_scanned: _OptInt = None
    r2_expired_deleted: _OptInt = None
    r2_budget_evicted: _OptInt = None
    spools_unlinked: _OptInt = None
    r2_bytes_before: _OptInt = None
    r2_bytes_after: _OptInt = None
    r2_bytes_reclaimed: _OptInt = None
    duration_ms: _OptInt = None
    finished_at: _OptFinishedAt = None
    warnings: _StrList = Field(default_factory=list)

    def to_model(self, *, default_dry_run: bool = False) -> JanitorSweepResult:
        return JanitorSweepResult(
            dry_run=default_dry_run if self.dry_run is None else self.dry_run,
            r2_objects_scanned=self.r2_objects_scanned or 0,
            r2_expired_deleted=self.r2_expired_deleted or 0,
            r2_budget_evicted=self.r2_budget_evicted or 0,
            spools_unlinked=self.spools_unlinked or 0,
            r2_bytes_before=self.r2_bytes_before,
            r2_bytes_after=self.r2_bytes_after,
            r2_bytes_reclaimed=self.r2_bytes_reclaimed,
            duration_ms=self.duration_ms,
            finished_at=self.finished_at,
            warnings=list(self.warnings),
        )


class _RawAlert(_BoundaryRecord):
    code: _OptStr = None
    name: _OptStr = None
    message: _OptStr = None
    severity: _OptStr = None

    def to_model(self) -> ArtifactCacheAlert:
        code = self.code or self.name or "alert"
        return ArtifactCacheAlert(
            code=code,
            severity=self.severity or "warning",
            message=self.message or code,
        )


def _parse_alerts(raw: object) -> list[ArtifactCacheAlert]:
    if not isinstance(raw, list):
        return []
    items = cast("list[object]", raw)
    alerts: list[ArtifactCacheAlert] = []
    for item in items:
        if isinstance(item, str) and item.strip():
            text = item.strip()
            alerts.append(ArtifactCacheAlert(code=text, severity="warning", message=text))
        elif isinstance(item, dict):
            alerts.append(_RawAlert.model_validate(item).to_model())
    return alerts


_AlertList = Annotated[list[ArtifactCacheAlert], BeforeValidator(_parse_alerts)]


class _RawSummary(_BoundaryRecord):
    status: _OptStr = None
    ok: _OptBool = None
    uptime_secs: _OptFloat = None
    uptime_s: _OptFloat = None
    active_entries: _OptInt = None
    active_stream_leases: _OptInt = None
    spool_bytes_live: _OptInt = None
    spool_disk_total_bytes: _OptInt = None
    spool_disk_used_bytes: _OptInt = None
    spool_disk_free_bytes: _OptInt = None
    spool_utilization_pct: _OptFloat = None
    max_r2_bytes: _OptInt = None
    r2_bytes_used: _OptInt = None
    r2_bytes_live: _OptInt = None
    r2_ttl_secs: _OptInt = None
    process_rss_bytes: _OptInt = None
    spool: Annotated[_RawSpool | None, _non_empty_record(_RawSpool)] = None
    r2: Annotated[_RawR2 | None, _non_empty_record(_RawR2)] = None
    process: Annotated[_RawProcess | None, _non_empty_record(_RawProcess)] = None
    memory: Annotated[_RawProcess | None, _non_empty_record(_RawProcess)] = None
    counters: Annotated[_RawCounters | None, _non_empty_record(_RawCounters)] = None
    last_janitor_sweep: Annotated[_RawSweep | None, _non_empty_record(_RawSweep)] = None
    last_sweep: Annotated[_RawSweep | None, _non_empty_record(_RawSweep)] = None
    alerts: _AlertList = Field(default_factory=list)


def _first_int(*values: int | None) -> int | None:
    for value in values:
        if value is not None:
            return value
    return None


def _first_float(*values: float | None) -> float | None:
    for value in values:
        if value is not None:
            return value
    return None


def _derive_status(
    upstream_status: str | None,
    alerts: list[ArtifactCacheAlert],
    spool_utilization_pct: float | None,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheServiceStatus:
    normalized = (upstream_status or "").lower()
    if normalized in {"degraded", "error", "unhealthy", "critical"}:
        return ArtifactCacheServiceStatus.DEGRADED
    if alerts:
        return ArtifactCacheServiceStatus.DEGRADED
    if spool_utilization_pct is not None and spool_utilization_pct >= degraded_spool_pct:
        return ArtifactCacheServiceStatus.DEGRADED
    return ArtifactCacheServiceStatus.ONLINE


def _normalize_summary_record(
    service_url: str,
    summary: _RawSummary,
    fetched_at: float,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheStatus:
    spool = summary.spool
    r2 = summary.r2
    process = summary.process
    memory = summary.memory
    spool_bytes_live = _first_int(
        summary.spool_bytes_live, spool.live_bytes if spool is not None else None
    )
    spool_disk_total_bytes = _first_int(
        summary.spool_disk_total_bytes, spool.disk_total_bytes if spool is not None else None
    )
    spool_disk_used_bytes = _first_int(
        summary.spool_disk_used_bytes, spool.disk_used_bytes if spool is not None else None
    )
    spool_disk_free_bytes = _first_int(
        summary.spool_disk_free_bytes, spool.disk_free_bytes if spool is not None else None
    )
    spool_utilization_pct = _first_float(
        summary.spool_utilization_pct, spool.utilization_pct if spool is not None else None
    )
    if (
        spool_utilization_pct is None
        and spool_disk_total_bytes is not None
        and spool_disk_total_bytes > 0
    ):
        used = spool_disk_used_bytes if spool_disk_used_bytes is not None else spool_bytes_live
        if used is not None:
            spool_utilization_pct = round(100.0 * used / spool_disk_total_bytes, 2)

    raw_sweep = summary.last_janitor_sweep or summary.last_sweep
    last_sweep = raw_sweep.to_model() if raw_sweep is not None else None
    r2_bytes_used = _first_int(
        summary.r2_bytes_used,
        summary.r2_bytes_live,
        r2.used_bytes if r2 is not None else None,
        last_sweep.r2_bytes_after if last_sweep is not None else None,
    )
    alerts = list(summary.alerts)
    derived = _derive_status(
        summary.status, alerts, spool_utilization_pct, degraded_spool_pct=degraded_spool_pct
    )
    return ArtifactCacheStatus(
        configured=True,
        reachable=True,
        error=None,
        service_url=service_url,
        status=derived,
        uptime_secs=_first_float(summary.uptime_secs, summary.uptime_s),
        active_entries=summary.active_entries,
        active_stream_leases=summary.active_stream_leases,
        spool_bytes_live=spool_bytes_live,
        spool_disk_total_bytes=spool_disk_total_bytes,
        spool_disk_used_bytes=spool_disk_used_bytes,
        spool_disk_free_bytes=spool_disk_free_bytes,
        spool_utilization_pct=spool_utilization_pct,
        max_r2_bytes=_first_int(summary.max_r2_bytes, r2.max_bytes if r2 is not None else None),
        r2_bytes_used=r2_bytes_used,
        r2_ttl_secs=_first_int(summary.r2_ttl_secs, r2.ttl_secs if r2 is not None else None),
        process_rss_bytes=_first_int(
            summary.process_rss_bytes,
            process.rss_bytes if process is not None else None,
            memory.rss_bytes if memory is not None else None,
        ),
        counters=summary.counters.to_model() if summary.counters is not None else None,
        last_janitor_sweep=last_sweep,
        alerts=alerts,
        fetched_at=fetched_at,
    )


def normalize_summary(
    service_url: str,
    raw: Mapping[str, object],
    fetched_at: float,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheStatus:
    return _normalize_summary_record(
        service_url,
        _RawSummary.model_validate(raw),
        fetched_at,
        degraded_spool_pct=degraded_spool_pct,
    )


def _normalize_healthz(
    service_url: str,
    summary: _RawSummary,
    fetched_at: float,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheStatus:
    spool_utilization_pct = summary.spool_utilization_pct
    degraded = (
        summary.ok is False
        or (
            summary.status is not None
            and summary.status.lower() in {"degraded", "error", "unhealthy"}
        )
        or (spool_utilization_pct is not None and spool_utilization_pct >= degraded_spool_pct)
    )
    alerts = list(summary.alerts)
    return ArtifactCacheStatus(
        configured=True,
        reachable=True,
        error=None,
        service_url=service_url,
        status=(
            ArtifactCacheServiceStatus.DEGRADED
            if degraded or alerts
            else ArtifactCacheServiceStatus.ONLINE
        ),
        uptime_secs=_first_float(summary.uptime_secs, summary.uptime_s),
        active_entries=summary.active_entries,
        active_stream_leases=summary.active_stream_leases,
        spool_bytes_live=summary.spool_bytes_live,
        spool_disk_total_bytes=summary.spool_disk_total_bytes,
        spool_disk_used_bytes=summary.spool_disk_used_bytes,
        spool_disk_free_bytes=summary.spool_disk_free_bytes,
        spool_utilization_pct=spool_utilization_pct,
        max_r2_bytes=summary.max_r2_bytes,
        r2_bytes_used=summary.r2_bytes_used,
        r2_ttl_secs=summary.r2_ttl_secs,
        process_rss_bytes=summary.process_rss_bytes,
        counters=summary.counters.to_model() if summary.counters is not None else None,
        last_janitor_sweep=(
            summary.last_janitor_sweep.to_model()
            if summary.last_janitor_sweep is not None
            else None
        ),
        alerts=alerts,
        fetched_at=fetched_at,
    )


def _decode_record[T: BaseModel](model: type[T], content: bytes) -> T:
    if len(content) > _MAX_BODY_BYTES:
        msg = "Artifact cache relay response exceeded size limit."
        raise ArtifactsUpstreamError(msg)
    if not content.strip():
        return model.model_validate({})
    try:
        return model.model_validate_json(content)
    except ValidationError as exc:
        msg = "Artifact cache relay returned unexpected payload."
        raise ArtifactsUpstreamError(msg) from exc


@final
class ArtifactsClient:
    """Async client for querying artifact cache health/summary and triggering sweeps."""

    def __init__(  # noqa: PLR0913
        self,
        base_url: str,
        admin_token: str = "",
        *,
        clock: Callable[[], float] = time.time,
        timeout_s: float = _DEFAULT_TIMEOUT_S,
        cache_ttl_s: float = _DEFAULT_CACHE_TTL_S,
        degraded_spool_pct_fn: Callable[[], float] | None = None,
    ) -> None:
        self._base_url = _normalize_service_url(base_url)
        self._admin_token = admin_token.strip()
        self._clock = clock
        self._timeout_s = timeout_s
        self._cache_ttl_s = cache_ttl_s
        self._degraded_spool_pct_fn = degraded_spool_pct_fn
        self._cached_status: ArtifactCacheStatus | None = None
        self._cached_at: float = 0.0

    @property
    def configured(self) -> bool:
        return bool(self._base_url)

    @property
    def has_admin_token(self) -> bool:
        return bool(self._admin_token)

    def invalidate_cache(self) -> None:
        self._cached_status = None
        self._cached_at = 0.0

    async def get_status(self, *, force: bool = False) -> ArtifactCacheStatus:
        now = self._clock()
        if not self._base_url:
            return ArtifactCacheStatus(
                configured=False,
                reachable=False,
                error=None,
                service_url=None,
                status=ArtifactCacheServiceStatus.UNCONFIGURED,
                fetched_at=now,
            )
        if (
            not force
            and self._cached_status is not None
            and (now - self._cached_at) < self._cache_ttl_s
        ):
            return self._cached_status

        result = await self._fetch_status(now)
        self._cached_status = result
        self._cached_at = now
        return result

    async def _fetch_status(self, now: float) -> ArtifactCacheStatus:
        try:
            async with (
                asyncio.timeout(self._timeout_s + 1.0),
                http_client(
                    timeout=self._timeout_s,
                    follow_redirects=False,
                    trust_env=False,
                ) as client,
            ):
                if self._admin_token:
                    summary = await client.get(
                        f"{self._base_url}/v1/admin/summary",
                        headers={
                            "Authorization": f"Bearer {self._admin_token}",
                            "Accept": "application/json",
                        },
                    )
                    if summary.is_success:
                        record = _decode_record(_RawSummary, summary.content)
                        degraded_pct = (
                            self._degraded_spool_pct_fn()
                            if self._degraded_spool_pct_fn is not None
                            else _DEGRADED_SPOOL_PCT
                        )
                        return _normalize_summary_record(
                            self._base_url, record, now, degraded_spool_pct=degraded_pct
                        )
                    if summary.status_code != HTTPStatus.NOT_FOUND:
                        return self._unreachable(
                            now, f"Artifact cache summary returned HTTP {summary.status_code}."
                        )

                health = await client.get(
                    f"{self._base_url}/healthz",
                    headers={"Accept": "application/json"},
                )
                if not health.is_success:
                    return self._unreachable(
                        now, f"Artifact cache healthz returned HTTP {health.status_code}."
                    )
                health_record = _decode_record(_RawSummary, health.content)
                degraded_pct = (
                    self._degraded_spool_pct_fn()
                    if self._degraded_spool_pct_fn is not None
                    else _DEGRADED_SPOOL_PCT
                )
                return _normalize_healthz(
                    self._base_url, health_record, now, degraded_spool_pct=degraded_pct
                )
        except ArtifactsUpstreamError as exc:
            return self._unreachable(now, str(exc))
        except (httpx2.HTTPError, TimeoutError):
            return self._unreachable(now, "Unable to reach artifact cache relay.")

    def _unreachable(self, now: float, message: str) -> ArtifactCacheStatus:
        return ArtifactCacheStatus(
            configured=True,
            reachable=False,
            error=message,
            service_url=self._base_url,
            status=ArtifactCacheServiceStatus.DEGRADED,
            fetched_at=now,
        )

    async def trigger_janitor_sweep(self, *, dry_run: bool) -> JanitorSweepResult:
        if not self._base_url or not self._admin_token:
            msg = "Artifact cache janitor is not configured."
            raise ArtifactsNotConfiguredError(msg)
        query_flag = "true" if dry_run else "false"
        try:
            async with (
                asyncio.timeout(self._timeout_s + 5.0),
                http_client(
                    timeout=self._timeout_s,
                    follow_redirects=False,
                    trust_env=False,
                ) as client,
            ):
                response = await client.post(
                    f"{self._base_url}/v1/admin/janitor/sweep",
                    params={"dry_run": query_flag},
                    json={"dry_run": dry_run},
                    headers={
                        "Authorization": f"Bearer {self._admin_token}",
                        "Accept": "application/json",
                    },
                )
                if not response.is_success:
                    msg = f"Artifact cache janitor returned HTTP {response.status_code}."
                    raise ArtifactsUpstreamError(msg)
                raw_sweep = _decode_record(_RawSweep, response.content)
        except ArtifactsClientError:
            raise
        except (httpx2.HTTPError, TimeoutError) as exc:
            msg = "Unable to reach artifact cache relay."
            raise ArtifactsUpstreamError(msg) from exc

        result = raw_sweep.to_model(default_dry_run=dry_run)
        if not dry_run:
            self.invalidate_cache()
        return result
