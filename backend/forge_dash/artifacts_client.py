"""Async HTTP client and TTL cache for the Forge CI Artifact Cache relay."""

from __future__ import annotations

import asyncio
import time
from http import HTTPStatus
from typing import TYPE_CHECKING, Literal, cast, final
from urllib.parse import urlsplit

import httpx2
from pydantic import BaseModel, Field, TypeAdapter, ValidationError

if TYPE_CHECKING:
    from collections.abc import Callable

_DEFAULT_TIMEOUT_S = 5.0
_DEFAULT_CACHE_TTL_S = 10.0
_MAX_BODY_BYTES = 256 * 1024
_DEGRADED_SPOOL_PCT = 85.0
_JSON_OBJECT = TypeAdapter(dict[str, object])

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


class ArtifactCacheStatus(BaseModel):
    configured: bool
    reachable: bool
    error: str | None = None
    service_url: str | None = None
    status: Literal["online", "degraded", "unconfigured"]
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


def _as_dict(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        return {}
    raw = cast("dict[object, object]", value)
    return {str(k): v for k, v in raw.items()}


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


def _as_bool(value: object, *, default: bool = False) -> bool:
    return value if isinstance(value, bool) else default


def _as_str_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    items = cast("list[object]", value)
    return [item.strip() for item in items if isinstance(item, str) and item.strip()]


def _parse_counters(raw: object) -> ArtifactCacheCounters | None:
    data = _as_dict(raw)
    if not data:
        return None
    return ArtifactCacheCounters(
        uploads_started=_as_int(data.get("uploads_started")) or 0,
        uploads_completed=_as_int(data.get("uploads_completed")) or 0,
        uploads_failed=_as_int(data.get("uploads_failed")) or 0,
        stream_leases_granted=_as_int(data.get("stream_leases_granted")) or 0,
        r2_redirects_granted=_as_int(data.get("r2_redirects_granted")) or 0,
        bytes_uploaded_total=_as_int(data.get("bytes_uploaded_total")) or 0,
        bytes_streamed_total=_as_int(data.get("bytes_streamed_total")) or 0,
        r2_commit_errors=_as_int(data.get("r2_commit_errors")) or 0,
        direct_r2_uploads_completed=_as_int(data.get("direct_r2_uploads_completed")) or 0,
        direct_r2_bytes_uploaded=_as_int(data.get("direct_r2_bytes_uploaded")) or 0,
        direct_r2_fallbacks_to_relay=_as_int(data.get("direct_r2_fallbacks_to_relay")) or 0,
    )


def _parse_sweep(raw: object, *, default_dry_run: bool = False) -> JanitorSweepResult | None:
    data = _as_dict(raw)
    if not data:
        return None
    finished = data.get("finished_at")
    finished_at: float | str | None = None
    if isinstance(finished, (int, float)) and not isinstance(finished, bool):
        finished_at = float(finished)
    elif isinstance(finished, str) and finished.strip():
        finished_at = finished.strip()
    return JanitorSweepResult(
        dry_run=_as_bool(data.get("dry_run"), default=default_dry_run),
        r2_objects_scanned=_as_int(data.get("r2_objects_scanned")) or 0,
        r2_expired_deleted=_as_int(data.get("r2_expired_deleted")) or 0,
        r2_budget_evicted=_as_int(data.get("r2_budget_evicted")) or 0,
        spools_unlinked=_as_int(data.get("spools_unlinked")) or 0,
        r2_bytes_before=_as_int(data.get("r2_bytes_before")),
        r2_bytes_after=_as_int(data.get("r2_bytes_after")),
        r2_bytes_reclaimed=_as_int(data.get("r2_bytes_reclaimed")),
        duration_ms=_as_int(data.get("duration_ms")),
        finished_at=finished_at,
        warnings=_as_str_list(data.get("warnings")),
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
            entry = _as_dict(cast("object", item))
            code = _as_str(entry.get("code")) or _as_str(entry.get("name")) or "alert"
            message = _as_str(entry.get("message")) or code
            severity = _as_str(entry.get("severity")) or "warning"
            alerts.append(ArtifactCacheAlert(code=code, severity=severity, message=message))
    return alerts


def _first_int(*values: object) -> int | None:
    for value in values:
        parsed = _as_int(value)
        if parsed is not None:
            return parsed
    return None


def _first_float(*values: object) -> float | None:
    for value in values:
        parsed = _as_float(value)
        if parsed is not None:
            return parsed
    return None


def _derive_status(
    upstream_status: str | None,
    alerts: list[ArtifactCacheAlert],
    spool_utilization_pct: float | None,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> Literal["online", "degraded"]:
    normalized = (upstream_status or "").lower()
    if normalized in {"degraded", "error", "unhealthy", "critical"}:
        return "degraded"
    if alerts:
        return "degraded"
    if spool_utilization_pct is not None and spool_utilization_pct >= degraded_spool_pct:
        return "degraded"
    return "online"


def normalize_summary(
    service_url: str,
    raw: dict[str, object],
    fetched_at: float,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheStatus:
    spool = _as_dict(raw.get("spool"))
    r2 = _as_dict(raw.get("r2"))
    process = _as_dict(raw.get("process"))
    memory = _as_dict(raw.get("memory"))
    spool_bytes_live = _first_int(raw.get("spool_bytes_live"), spool.get("live_bytes"))
    spool_disk_total_bytes = _first_int(
        raw.get("spool_disk_total_bytes"), spool.get("disk_total_bytes")
    )
    spool_disk_used_bytes = _first_int(
        raw.get("spool_disk_used_bytes"), spool.get("disk_used_bytes")
    )
    spool_disk_free_bytes = _first_int(
        raw.get("spool_disk_free_bytes"), spool.get("disk_free_bytes")
    )
    spool_utilization_pct = _first_float(
        raw.get("spool_utilization_pct"), spool.get("utilization_pct")
    )
    if (
        spool_utilization_pct is None
        and spool_disk_total_bytes is not None
        and spool_disk_total_bytes > 0
    ):
        used = spool_disk_used_bytes if spool_disk_used_bytes is not None else spool_bytes_live
        if used is not None:
            spool_utilization_pct = round(100.0 * used / spool_disk_total_bytes, 2)

    last_sweep = _parse_sweep(raw.get("last_janitor_sweep") or raw.get("last_sweep"))
    r2_bytes_used = _first_int(
        raw.get("r2_bytes_used"),
        raw.get("r2_bytes_live"),
        r2.get("used_bytes"),
        last_sweep.r2_bytes_after if last_sweep is not None else None,
    )
    alerts = _parse_alerts(raw.get("alerts"))
    upstream_status = _as_str(raw.get("status"))
    derived = _derive_status(
        upstream_status, alerts, spool_utilization_pct, degraded_spool_pct=degraded_spool_pct
    )
    return ArtifactCacheStatus(
        configured=True,
        reachable=True,
        error=None,
        service_url=service_url,
        status=derived,
        uptime_secs=_first_float(raw.get("uptime_secs"), raw.get("uptime_s")),
        active_entries=_first_int(raw.get("active_entries")),
        active_stream_leases=_first_int(raw.get("active_stream_leases")),
        spool_bytes_live=spool_bytes_live,
        spool_disk_total_bytes=spool_disk_total_bytes,
        spool_disk_used_bytes=spool_disk_used_bytes,
        spool_disk_free_bytes=spool_disk_free_bytes,
        spool_utilization_pct=spool_utilization_pct,
        max_r2_bytes=_first_int(raw.get("max_r2_bytes"), r2.get("max_bytes")),
        r2_bytes_used=r2_bytes_used,
        r2_ttl_secs=_first_int(raw.get("r2_ttl_secs"), r2.get("ttl_secs")),
        process_rss_bytes=_first_int(
            raw.get("process_rss_bytes"),
            process.get("rss_bytes"),
            memory.get("rss_bytes"),
        ),
        counters=_parse_counters(raw.get("counters")),
        last_janitor_sweep=last_sweep,
        alerts=alerts,
        fetched_at=fetched_at,
    )


def _normalize_healthz(
    service_url: str,
    raw: dict[str, object],
    fetched_at: float,
    *,
    degraded_spool_pct: float = _DEGRADED_SPOOL_PCT,
) -> ArtifactCacheStatus:
    ok = raw.get("ok")
    status_str = _as_str(raw.get("status"))
    spool_utilization_pct = _first_float(raw.get("spool_utilization_pct"))
    degraded = (
        ok is False
        or (status_str is not None and status_str.lower() in {"degraded", "error", "unhealthy"})
        or (spool_utilization_pct is not None and spool_utilization_pct >= degraded_spool_pct)
    )
    alerts = _parse_alerts(raw.get("alerts"))
    return ArtifactCacheStatus(
        configured=True,
        reachable=True,
        error=None,
        service_url=service_url,
        status="degraded" if degraded or alerts else "online",
        uptime_secs=_first_float(raw.get("uptime_secs"), raw.get("uptime_s")),
        active_entries=_first_int(raw.get("active_entries")),
        active_stream_leases=_first_int(raw.get("active_stream_leases")),
        spool_bytes_live=_first_int(raw.get("spool_bytes_live")),
        spool_disk_total_bytes=_first_int(raw.get("spool_disk_total_bytes")),
        spool_disk_used_bytes=_first_int(raw.get("spool_disk_used_bytes")),
        spool_disk_free_bytes=_first_int(raw.get("spool_disk_free_bytes")),
        spool_utilization_pct=spool_utilization_pct,
        max_r2_bytes=_first_int(raw.get("max_r2_bytes")),
        r2_bytes_used=_first_int(raw.get("r2_bytes_used")),
        r2_ttl_secs=_first_int(raw.get("r2_ttl_secs")),
        process_rss_bytes=_first_int(raw.get("process_rss_bytes")),
        counters=_parse_counters(raw.get("counters")),
        last_janitor_sweep=_parse_sweep(raw.get("last_janitor_sweep")),
        alerts=alerts,
        fetched_at=fetched_at,
    )


def _decode_json_object(content: bytes) -> dict[str, object]:
    if len(content) > _MAX_BODY_BYTES:
        msg = "Artifact cache relay response exceeded size limit."
        raise ArtifactsUpstreamError(msg)
    if not content.strip():
        return {}
    try:
        return _JSON_OBJECT.validate_json(content)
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
                status="unconfigured",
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
                        payload = _decode_json_object(summary.content)
                        degraded_pct = (
                            self._degraded_spool_pct_fn()
                            if self._degraded_spool_pct_fn is not None
                            else _DEGRADED_SPOOL_PCT
                        )
                        return normalize_summary(
                            self._base_url, payload, now, degraded_spool_pct=degraded_pct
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
                health_payload = _decode_json_object(health.content)
                degraded_pct = (
                    self._degraded_spool_pct_fn()
                    if self._degraded_spool_pct_fn is not None
                    else _DEGRADED_SPOOL_PCT
                )
                return _normalize_healthz(
                    self._base_url, health_payload, now, degraded_spool_pct=degraded_pct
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
            status="degraded",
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
                payload = _decode_json_object(response.content)
        except ArtifactsClientError:
            raise
        except (httpx2.HTTPError, TimeoutError) as exc:
            msg = "Unable to reach artifact cache relay."
            raise ArtifactsUpstreamError(msg) from exc

        result = _parse_sweep(payload, default_dry_run=dry_run)
        if result is None:
            result = JanitorSweepResult(dry_run=dry_run)
        if not dry_run:
            self.invalidate_cache()
        return result
