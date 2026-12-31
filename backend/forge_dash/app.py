"""FastAPI application: agent ingest, history, live stream and the built frontend."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated, Final, cast, final
from uuid import uuid4

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ValidationError

from forge_dash.admin_keys import AdminKeys
from forge_dash.artifacts_client import ArtifactCacheStatus, ArtifactsClient
from forge_dash.attestation_stats import install_attestation_stats
from forge_dash.browser_login import redirect
from forge_dash.columnar import HistoryWindow, history_json, history_proto
from forge_dash.config import Settings
from forge_dash.efficiency import fleet_efficiency_summary
from forge_dash.fleet_policy import (
    ActionReceipt,
    DrainRequest,
    FleetActionKind,
    FleetHost,
    FleetPolicy,
    RequestedAction,
    compute_fleet_config_drift,
    fleet_host,
    is_scheduled_off_now,
)
from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.git_ops import (
    SNAPSHOT_LIMITS,
    ActionsSnapshot,
    GitOpsFeed,
    HostedRunnerEvent,
    JobFilters,
    JobsFeed,
    RunnerEvent,
    jobs_feed,
)
from forge_dash.git_ops_pool import SignalPool, SignalStatus, lane_visible
from forge_dash.git_ops_store import GitOpsState, SignalGitOpsClient
from forge_dash.ingest_v2 import EnvelopeError, envelope_json
from forge_dash.janitor_watch import JanitorStore, JanitorSummary
from forge_dash.models import (
    FleetEfficiencySummary,
    History,
    HostStatus,
    IngestSample,
    Sample,
    enrich_sample_diagnostics,
)
from forge_dash.operator import install_operator
from forge_dash.ram_layer import RamLayerStore, RamLayerSummary
from forge_dash.run_views import install_run_views
from forge_dash.settings_api import install_settings
from forge_dash.soldr_pairing import install_pairing_routes
from forge_dash.store import MetricsStore
from forge_dash.stream_v2 import StreamEncoder, frame_event
from forge_dash.tenant import install_tenant
from forge_dash.utilization import SlotBreakdown, slot_breakdown
from forge_dash.viewer import PRIVATE, install_viewer

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
    from pathlib import Path

    from fastapi.params import Depends as Dependency

    from forge_dash.browser_login import BrowserLogin
    from forge_dash.git_ops import PoolHost
    from forge_dash.models import HostInfo
    from forge_dash.store import StreamEvent
    from forge_dash.viewer import Viewer

# Served elsewhere or not at all, so never part of the stored sample.
_NOT_IN_SAMPLE: Final = {"hardware", "ram_layer", "janitor", "mem_guard"}


@dataclass(frozen=True)
class IngestLimits:
    max_bytes: int = 64 * 1024
    max_admin_bytes: int = 64 * 1024


INGEST_LIMITS = IngestLimits()

MAX_SUBSCRIBERS = 500
KEEPALIVE_S = 15.0
HISTORY_MAX_S = 2 * 60 * 60
STREAM_VERSION_HEADER = "X-Forge-Stream-Version"
PROTOBUF_MEDIA_TYPE = "application/x-protobuf"
WRONG_HOST = "token does not belong to claimed host"

_log = logging.getLogger("forge_dash.ingest")
_ops_audit = logging.getLogger("uvicorn.error.forge_dash.ops")

_CSP = (
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
)


def _host_for_token(token: str, token_hashes: dict[str, str]) -> str | None:
    digest = hashlib.sha256(token.encode()).hexdigest()
    match: str | None = None
    for host_id, expected in token_hashes.items():
        # Compare against every entry so timing does not reveal which host matched.
        if hmac.compare_digest(digest, expected):
            match = host_id
    return match


def _authenticate(authorization: str | None, token_hashes: dict[str, str]) -> str:
    scheme, _, token = (authorization or "").partition(" ")
    host_id = _host_for_token(token, token_hashes) if scheme.lower() == "bearer" and token else None
    if host_id is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid ingest token")
    return host_id


def _authenticate_claim(
    authorization: str | None, claimed: str | None, token_hashes: dict[str, str]
) -> str:
    """Authenticate a self-identifying agent: the token must belong to the claimed host.

    Never attributes data to a host other than the one the agent says it is.
    """
    host_id = _authenticate(authorization, token_hashes)
    if claimed is not None and not hmac.compare_digest(claimed, host_id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, WRONG_HOST)
    return host_id


async def _read_body(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and (not declared.isdigit() or int(declared) > limit):
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "sample too large")
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "sample too large")
    return body


def _validated_sample(body: bytes) -> IngestSample:
    try:
        values = IngestSample.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, exc.errors(include_url=False)
        ) from exc
    if values.mem_used_bytes > values.mem_total_bytes:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "mem_used > mem_total")
    return values


def _security_headers(response: Response, path: str) -> None:
    csp = _CSP
    if path in {"/dashboard", "/v2"} or path.startswith("/v2/"):
        csp = _CSP.replace("form-action 'none'", "form-action 'self'")
    elif path == "/soldr/pair":
        # Chromium checks the GitHub redirect against the submitting page's form policy.
        csp = _CSP.replace("form-action 'none'", "form-action 'self' https://github.com")
    response.headers.setdefault("Content-Security-Policy", csp)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    if path.startswith("/assets/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif not path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-cache")


def _compute_build_id(static_dir: Path | None) -> str | None:
    if static_dir is None:
        return None
    index = static_dir / "index.html"
    if not index.is_file():
        return None
    return hashlib.sha256(index.read_bytes()).hexdigest()[:16]


async def _sse_events(
    store: MetricsStore,
    queue: asyncio.Queue[StreamEvent | None],
    request: Request,
    *,
    initial: tuple[str, ...],
    render: Callable[[StreamEvent], str] | None = None,
) -> AsyncIterator[str]:
    """Server-sent events of one subscriber; ``render`` replaces the legacy JSON framing."""
    try:
        yield "retry: 3000\n\n"
        for frame in initial:
            yield frame
        while True:
            try:
                message = await asyncio.wait_for(queue.get(), timeout=KEEPALIVE_S)
            except TimeoutError:
                if await request.is_disconnected():
                    return
                yield ": keepalive\n\n"
                continue
            if message is None:
                yield "event: resync\ndata: {}\n\n"
                return
            frame = _delta_frame(store, message) if render is None else render(message)
            if frame:
                yield frame
    finally:
        store.unsubscribe(queue)


def _delta_frame(store: MetricsStore, event: StreamEvent) -> str:
    # Domain payloads remain flat for dashboards already open during a deploy.
    payload = cast("dict[str, object]", json.loads(event.data))
    payload["seq"] = event.sequence
    data = json.dumps(payload, separators=(",", ":"))
    return f"id: {store.cursor(event.sequence)}\nevent: {event.name}\ndata: {data}\n\n"


class DashboardSnapshot(BaseModel):
    seq: int
    version: str
    now: float
    hosts: list[HostStatus]
    gitops_version: str | None
    gitops_jobs: JobsFeed | None = None
    build_id: str | None = None


@final
class Dashboard:
    """Route handlers bound to one store, settings and clock."""

    def __init__(self, settings: Settings, clock: Callable[[], float]) -> None:
        self.settings = settings
        self.clock = clock
        self.configured_hosts: tuple[HostInfo, ...] = settings.configured_hosts()
        self.dell_hosts: tuple[str, ...] = tuple(
            host.id for host in self.configured_hosts if host.id.startswith("dell-")
        )
        self.store = MetricsStore(
            (h.id for h in self.configured_hosts), retention_s=settings.retention_s
        )
        self.ram_layer = RamLayerStore()
        self.janitor = JanitorStore()
        self.legacy_ingests = 0
        self.signal_pool = SignalPool()
        self.build_id = settings.build_commit or _compute_build_id(settings.static_dir)
        self.cached_gitops_jobs: Callable[[float], JobsFeed | None] | None = None

    def authenticate(self, authorization: str | None, claimed: str | None) -> str:
        host_id = _authenticate_claim(authorization, claimed, self.settings.token_hashes)
        if claimed is None:
            self.legacy_ingests += 1
            if self.legacy_ingests == 1 or self.legacy_ingests % 1000 == 0:
                _log.warning(
                    "legacy ingest without X-Forge-Host from %s (count=%d)",
                    host_id,
                    self.legacy_ingests,
                )
        return host_id

    async def security_headers(
        self, request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        response = await call_next(request)
        _security_headers(response, request.url.path)
        if self.build_id is not None and request.url.path.startswith("/api/"):
            response.headers.setdefault("X-Forge-Build", self.build_id)
        return response

    async def healthz(self) -> dict[str, bool | int]:
        return {"ok": True, "subscribers": self.store.subscriber_count}

    async def efficiency(self, response: Response) -> FleetEfficiencySummary:
        await self.signal_pool.read()
        response.headers["Cache-Control"] = "public, max-age=5"
        now = self.clock()
        dash_cfg = self.signal_pool.dashboard_settings(self.settings)
        return fleet_efficiency_summary(
            self.host_statuses(now),
            now,
            circuit_headroom_warn_pct=dash_cfg.circuit_headroom_warn_pct,
        )

    async def ingest(
        self,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        x_forge_host: Annotated[str | None, Header()] = None,
    ) -> Response:
        host_id = self.authenticate(authorization, x_forge_host)
        return self._accept(host_id, _validated_sample(await self._body(request, host_id)))

    async def ingest_v2(
        self,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        x_forge_host: Annotated[str | None, Header()] = None,
    ) -> Response:
        """``/api/ingest`` for a Protobuf ``IngestEnvelope``: same token, limits and store."""
        host_id = self.authenticate(authorization, x_forge_host)
        media_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
        if media_type != PROTOBUF_MEDIA_TYPE:
            raise HTTPException(
                status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, f"expected {PROTOBUF_MEDIA_TYPE}"
            )
        try:
            body = envelope_json(await self._body(request, host_id))
        except EnvelopeError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
        return self._accept(host_id, _validated_sample(body))

    async def _body(self, request: Request, host_id: str) -> bytes:
        limit = (
            INGEST_LIMITS.max_admin_bytes if host_id == "admin-droplet" else INGEST_LIMITS.max_bytes
        )
        return await _read_body(request, limit)

    def _accept(self, host_id: str, values: IngestSample) -> Response:
        now = self.clock()
        previous = self.store.latest(host_id)
        if previous is not None and now - previous.ts < self.settings.min_interval_s:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "sampling too fast")
        if values.hardware is not None:
            self.store.set_hardware(host_id, values.hardware)
        dash_cfg = self.signal_pool.dashboard_settings(self.settings)
        sample = enrich_sample_diagnostics(
            Sample.model_validate({**values.model_dump(exclude=_NOT_IN_SAMPLE), "ts": now}),
            attestation_fresh_s=dash_cfg.attestation_fresh_s,
        )
        self.store.add(host_id, sample)
        # Job names stay out of the sample, so only /api/ram-layer serves them.
        if values.ram_layer is not None:
            self.ram_layer.record(host_id, values.ram_layer, now)
        self.janitor.ingest(host_id, values.janitor, self._scheduled_off(), now)
        payload = {
            "host": host_id,
            "sample": sample.model_dump(mode="json", exclude_none=True),
        }
        if values.hardware is not None:
            payload["hardware"] = values.hardware.model_dump(mode="json", exclude_none=True)
        self.store.publish(
            "sample",
            json.dumps(payload, separators=(",", ":")),
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    def _scheduled_off(self) -> frozenset[str]:
        hours = self.signal_pool.cached_operating_hours()
        return frozenset(h for h, oh in hours.items() if is_scheduled_off_now(oh))

    async def janitor_summary(self, response: Response) -> JanitorSummary:
        response.headers["Cache-Control"] = "private, no-store"
        await self.signal_pool.read()
        hosts = [(h.id, h.label) for h in self.configured_hosts if h.id in self.dell_hosts]
        return self.janitor.summary(hosts, self._scheduled_off(), self.clock())

    def host_statuses(self, now: float) -> list[HostStatus]:
        operating_hours = self.signal_pool.cached_operating_hours()
        online_after_s = self.signal_pool.dashboard_settings(self.settings).online_after_s
        out: list[HostStatus] = []
        for host in self.configured_hosts:
            latest = self.store.latest(host.id)
            last_seen = latest.ts if latest else None
            online = last_seen is not None and now - last_seen <= online_after_s
            out.append(
                HostStatus(
                    host=host,
                    online=online,
                    last_seen=last_seen,
                    latest=latest,
                    admin_jobs=self.store.latest_admin_jobs(host.id),
                    hardware=self.store.hardware(host.id),
                    btrfs_layers=self.store.latest_btrfs_layers(host.id),
                    disk_janitor=self.store.latest_disk_janitor(host.id),
                    deploy_mode=self.store.latest_deploy_mode(host.id),
                    dispatcher_telemetry=self.store.latest_dispatcher_telemetry(host.id),
                    power=self.store.latest_power(host.id),
                    operating_hours=operating_hours.get(host.id),
                )
            )
        return out

    async def hosts(self, response: Response) -> list[HostStatus]:
        await self.signal_pool.read()
        response.headers[STREAM_VERSION_HEADER] = self.store.cursor()
        return self.host_statuses(self.clock())

    async def utilization_slots(self) -> SlotBreakdown:
        snapshot = await self.signal_pool.read()
        now = self.clock()
        return slot_breakdown(snapshot, self.host_statuses(now), now)

    async def _history_windows(
        self, seconds: int | None
    ) -> tuple[float, int, dict[str, HistoryWindow]]:
        """The clock, the window (``dashboard.default_window_s``) and a copy of its rows."""
        await self.signal_pool.read()
        resolved_seconds = (
            seconds
            if seconds is not None
            else self.signal_pool.dashboard_settings(self.settings).default_window_s
        )
        now = self.clock()
        hosts = (h.id for h in self.configured_hosts)
        return now, resolved_seconds, self.store.windows(hosts, now - resolved_seconds)

    async def history(
        self,
        response: Response,
        seconds: Annotated[int | None, Query(ge=10, le=HISTORY_MAX_S)] = None,
    ) -> Response:
        now, resolved_seconds, windows = await self._history_windows(seconds)
        # Rendering two hours of five hosts takes long enough to stall ingest and the streams.
        payload = await run_in_threadpool(history_json, windows, now=now, seconds=resolved_seconds)
        headers = {**response.headers, STREAM_VERSION_HEADER: self.store.cursor()}
        return Response(
            content=payload,
            media_type="application/json",
            headers=headers,
        )

    async def ram_layer_summary(self, response: Response) -> RamLayerSummary:
        response.headers["Cache-Control"] = "private, no-store"
        hosts = [(h.id, h.label) for h in self.configured_hosts if h.id in self.dell_hosts]
        return self.ram_layer.summary(hosts, self.clock())

    async def history_v2(
        self,
        response: Response,
        seconds: Annotated[int | None, Query(ge=10, le=HISTORY_MAX_S)] = None,
    ) -> Response:
        """The history window as a ``forge.telemetry.v1.ColumnarHistoryResponse``."""
        now, resolved_seconds, windows = await self._history_windows(seconds)
        payload = await run_in_threadpool(history_proto, windows, now=now, seconds=resolved_seconds)
        headers = {**response.headers, STREAM_VERSION_HEADER: self.store.cursor()}
        return Response(content=payload, media_type=PROTOBUF_MEDIA_TYPE, headers=headers)

    async def stream(self, request: Request) -> StreamingResponse:
        if self.store.subscriber_count >= MAX_SUBSCRIBERS:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "too many viewers")
        # Capture the cursor and register the subscriber without yielding to an ingest.
        replay = self.store.replay(request.headers.get("Last-Event-ID"))
        now = self.clock()
        snapshot = DashboardSnapshot(
            seq=self.store.sequence,
            version=self.store.cursor(),
            now=now,
            hosts=self.host_statuses(now),
            gitops_version=self.store.gitops_version,
            gitops_jobs=self.cached_gitops_jobs(now) if self.cached_gitops_jobs else None,
            build_id=self.build_id,
        )
        payload = snapshot.model_dump_json()
        # A resume snapshot must not advance the browser's cursor past the replay.
        event_id = "" if replay else f"id: {snapshot.version}\n"
        initial = [
            f"{event_id}event: snapshot\ndata: {payload}\n\n",
            *(_delta_frame(self.store, event) for event in replay or ()),
        ]
        if self.build_id is not None:
            build = json.dumps({"id": self.build_id}, separators=(",", ":"))
            initial.append(f"event: build\ndata: {build}\n\n")
        queue = self.store.subscribe()
        return StreamingResponse(
            _sse_events(self.store, queue, request, initial=tuple(initial)),
            media_type="text/event-stream",
            headers={**PRIVATE, "X-Accel-Buffering": "no"},
        )

    async def stream_v2(self, request: Request) -> StreamingResponse:
        """The live stream as base64 ``forge.telemetry.v1.StreamFrame`` events (#232).

        Cursors, ``Last-Event-ID`` resume and the ``resync`` event are those of ``stream``.
        """
        if self.store.subscriber_count >= MAX_SUBSCRIBERS:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "too many viewers")
        store = self.store
        # Capture the cursor and register the subscriber without yielding to an ingest.
        replay = store.replay(request.headers.get("Last-Event-ID"))
        seq = store.sequence
        version = store.cursor()
        encoder = StreamEncoder()
        # As in `stream`, the state sent on a resume must not move the cursor past the replay.
        initial = encoder.connect_frames(
            self.host_statuses(self.clock()),
            seq=seq,
            event_id=None if replay else version,
            latest=not replay,
        )
        if store.gitops_version is not None and not replay:
            revision = int(store.gitops_version.rpartition(":")[2])
            ping = pb.StreamFrame(seq=seq, git_ops=pb.GitOpsPing(revision=revision))
            initial.append(frame_event(ping, version))
        initial.extend(
            encoder.event_frames(event, store.cursor(event.sequence)) for event in replay or ()
        )
        if self.build_id is not None:
            initial.append(frame_event(pb.StreamFrame(seq=seq, build_id=self.build_id)))

        def render(event: StreamEvent) -> str:
            return encoder.event_frames(event, store.cursor(event.sequence))

        queue = store.subscribe()
        return StreamingResponse(
            _sse_events(store, queue, request, initial=tuple(initial), render=render),
            media_type="text/event-stream",
            headers={**PRIVATE, "X-Accel-Buffering": "no", STREAM_VERSION_HEADER: version},
        )


async def _read_git_ops[T: BaseModel](request: Request, model: type[T], limit: int) -> T:
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "snapshot too large")
    try:
        return model.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid snapshot") from exc


_ADMIN_UNAUTHORIZED = {**PRIVATE, "WWW-Authenticate": "Bearer"}


def _install_fleet_policy(
    app: FastAPI, dash: Dashboard, browser: BrowserLogin, pool: SignalPool, admin: list[Dependency]
) -> None:
    ledger = SignalStatus()

    @app.get("/api/git-ops/fleet", dependencies=admin)
    async def policy() -> FleetPolicy:
        pool_lanes, policy_hash = await asyncio.gather(pool.lanes(), ledger.policy_hash())
        now = dash.clock()
        hosts: list[FleetHost] = []
        fleet_host_ids = list(dash.dell_hosts)
        known_fleet = set(fleet_host_ids)
        for lane in sorted(pool_lanes or [], key=lambda entry: entry.host):
            if lane.host.startswith("dell-") and lane.host not in known_fleet:
                fleet_host_ids.append(lane.host)
                known_fleet.add(lane.host)
        dash_cfg = pool.dashboard_settings(dash.settings)
        for host in fleet_host_ids:
            latest = dash.store.latest(host)
            metrics_online = latest is not None and now - latest.ts <= dash_cfg.online_after_s
            host_lanes = sorted(
                [
                    lane
                    for lane in pool_lanes or []
                    if lane.host == host and lane_visible(lane, metrics_online=metrics_online)
                ],
                key=lambda entry: entry.lane,
            )
            dispatcher = host_lanes[0] if host_lanes else None
            oh_map = pool.cached_operating_hours()
            hosts.append(
                fleet_host(
                    host,
                    online=metrics_online or bool(host_lanes),
                    observation=dash.store.latest_fleet(host, now) if metrics_online else None,
                    now=now,
                    dispatcher=dispatcher,
                    lanes=host_lanes,
                    deploy_mode=(
                        dash.store.reported_deploy_mode(host, now) if metrics_online else None
                    ),
                    deploy_status=(
                        dash.store.latest_deploy_status(host, now) if metrics_online else None
                    ),
                    disk_janitor=dash.store.latest_disk_janitor(host) if metrics_online else None,
                    dispatcher_telemetry=(
                        dash.store.latest_dispatcher_telemetry(host) if metrics_online else None
                    ),
                    operating_hours=oh_map.get(host),
                    deploy_status_stale_s=dash_cfg.deploy_status_stale_s,
                )
            )
        return FleetPolicy(
            hosts=hosts,
            signal_policy_hash=policy_hash,
            config_drift=compute_fleet_config_drift(hosts, policy_hash),
        )

    @app.post("/api/git-ops/fleet/{host}/requests", status_code=status.HTTP_202_ACCEPTED)
    async def request_action(host: str, request: Request, response: Response) -> ActionReceipt:
        if not browser.signed_in(request):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "sign in required", PRIVATE)
        response.headers.update(PRIVATE)
        # BrowserLogin admits only the configured GitHub owner account.
        github = browser.github
        if github is None:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "fleet operator required")
        origin = f"{request.url.scheme}://{request.url.netloc}"
        if request.headers.get("origin") != origin:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "same-origin request required")
        if host not in dash.dell_hosts:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown fleet host")
        action = (await _read_git_ops(request, RequestedAction, INGEST_LIMITS.max_bytes)).root
        now = dash.clock()
        receipt = ActionReceipt(
            id=uuid4().hex,
            host=host,
            actor=f"github:{github.customer_id}",
            action=FleetActionKind(action.action),
            reason=action.reason,
            requested_at=now,
            expires_at=now + 60 * action.deadline_minutes
            if isinstance(action, DrainRequest)
            else None,
        )
        _ops_audit.warning("fleet_action_requested %s", receipt.model_dump_json())
        return receipt


def _publish_git_ops_event(dash: Dashboard, observed_at: float) -> None:
    payload = json.dumps({"type": "gitops", "observed_at": observed_at}, separators=(",", ":"))
    dash.store.publish("gitops", payload)


def _install_git_ops(
    app: FastAPI,
    dash: Dashboard,
    browser: BrowserLogin,
    state: GitOpsState,
    admin: list[Dependency],
) -> None:
    pool = dash.signal_pool
    _install_fleet_policy(app, dash, browser, pool, admin)

    def jobs_view(filters: JobFilters, hosts: list[PoolHost] | None, now: float) -> JobsFeed:
        return jobs_feed(state.actions, hosts, filters, now, history_store=state.history_store)

    def cached_jobs(now: float) -> JobsFeed | None:
        return (
            jobs_view(JobFilters(), pool.cached_lanes(), now) if state.actions is not None else None
        )

    dash.cached_gitops_jobs = cached_jobs

    @app.post("/api/git-ops/ingest", status_code=status.HTTP_204_NO_CONTENT)
    async def ingest_actions(
        request: Request, authorization: Annotated[str | None, Header()] = None
    ) -> Response:
        if _authenticate(authorization, dash.settings.token_hashes) != "admin-droplet":
            raise HTTPException(status.HTTP_403_FORBIDDEN, "admin droplet required")
        snapshot = await _read_git_ops(request, ActionsSnapshot, SNAPSHOT_LIMITS.max_bytes)
        if state.apply_snapshot(snapshot):
            state.schedule_mirror_snapshot(snapshot)
            _publish_git_ops_event(dash, snapshot.observed_at)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.post("/api/git-ops/runner-event", status_code=status.HTTP_204_NO_CONTENT)
    async def runner_event(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        x_forge_host: Annotated[str | None, Header()] = None,
    ) -> Response:
        host = dash.authenticate(authorization, x_forge_host)
        if host not in dash.dell_hosts:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "runner host required")
        event = await _read_git_ops(request, RunnerEvent, INGEST_LIMITS.max_bytes)
        hosted = HostedRunnerEvent.model_validate({"host": host, **event.model_dump()})
        state.apply_runner_event(hosted)
        state.schedule_mirror_runner_event(hosted)
        _publish_git_ops_event(dash, hosted.observed_at)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get("/api/git-ops", dependencies=admin)
    async def git_ops(response: Response) -> GitOpsFeed:
        await state.ensure_hydrated()
        response.headers[STREAM_VERSION_HEADER] = dash.store.cursor()
        return state.feed(now=dash.clock())

    @app.get("/api/git-ops/jobs", dependencies=admin)
    async def git_ops_jobs(response: Response, filters: Annotated[JobFilters, Query()]) -> JobsFeed:
        await state.ensure_hydrated()
        hosts = await pool.lanes()
        response.headers[STREAM_VERSION_HEADER] = dash.store.cursor()
        return jobs_view(filters, hosts, dash.clock())


def _install_legacy_routes(
    app: FastAPI,
    dash: Dashboard,
    browser: BrowserLogin,
    git_ops_state: GitOpsState | None,
    admin: list[Dependency],
) -> None:
    if not dash.settings.legacy_ingest or git_ops_state is None:

        async def retired() -> Response:
            return Response(status_code=status.HTTP_410_GONE)

        app.post("/api/ingest")(retired)
        app.post("/api/git-ops/ingest")(retired)
        app.post("/api/git-ops/runner-event")(retired)
        return

    app.post("/api/ingest", status_code=status.HTTP_204_NO_CONTENT)(dash.ingest)
    # The body is a Protobuf IngestEnvelope, which OpenAPI does not describe.
    app.post("/api/v2/ingest", status_code=status.HTTP_204_NO_CONTENT, include_in_schema=False)(
        dash.ingest_v2
    )
    app.get("/api/hosts", dependencies=admin)(dash.hosts)
    app.get("/api/ram-layer", dependencies=admin)(dash.ram_layer_summary)
    app.get("/api/janitor", dependencies=admin)(dash.janitor_summary)
    app.get("/api/utilization/slots", dependencies=admin)(dash.utilization_slots)
    app.get(
        "/api/history",
        response_model=History,
        dependencies=admin,
        response_model_exclude_none=True,
    )(dash.history)
    # The body is Protobuf (schemas/telemetry.proto), which OpenAPI does not describe.
    app.get("/api/v2/history", dependencies=admin, include_in_schema=False)(dash.history_v2)
    app.get("/api/stream", dependencies=admin)(dash.stream)
    # Each event carries a base64 Protobuf StreamFrame, which OpenAPI does not describe.
    app.get("/api/v2/stream", dependencies=admin, include_in_schema=False)(dash.stream_v2)
    _install_git_ops(app, dash, browser, git_ops_state, admin)


def _install_static_routes(
    app: FastAPI, dash: Dashboard, browser: BrowserLogin, viewer: Viewer, static_dir: Path
) -> None:
    @app.get("/", response_model=None)
    async def splash(request: Request) -> Response:
        if dash.settings.legacy_ingest:
            return browser.splash(request, static_dir)
        if viewer.orgs(request):
            return redirect("/v2")
        return FileResponse(static_dir / "splash.html", headers=PRIVATE)

    @app.get("/dashboard", response_model=None)
    async def dashboard(request: Request) -> Response:
        if not dash.settings.legacy_ingest:
            return redirect("/v2" if viewer.orgs(request) else "/")
        return browser.dashboard(request, static_dir)

    @app.get("/favicon.svg")
    async def favicon() -> FileResponse:
        return FileResponse(static_dir / "favicon.svg")

    app.mount("/assets", StaticFiles(directory=static_dir / "assets"), name="assets")


def create_app(
    settings: Settings | None = None,
    clock: Callable[[], float] = time.time,
) -> tuple[FastAPI, Dashboard]:
    """Build the ASGI app; also returns the handler object so tests can inspect its store."""
    resolved = settings if settings is not None else Settings.from_env()
    dash = Dashboard(resolved, clock)
    git_ops_state: GitOpsState | None = None

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncGenerator[None]:
        if git_ops_state is not None:
            await git_ops_state.hydrate(force=True)
        try:
            yield
        finally:
            if git_ops_state is not None:
                await git_ops_state.aclose()

    app = FastAPI(
        title="forge-ci.com",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.middleware("http")(dash.security_headers)
    app.get("/healthz")(dash.healthz)
    app.get("/api/efficiency")(dash.efficiency)
    static_dir = dash.settings.static_dir
    browser = install_pairing_routes(app, clock, static_dir)
    viewer = install_viewer(app, clock)

    admin_keys = AdminKeys.configured(resolved.admin_token_hashes, resolved.admin_key)

    async def require_admin(request: Request, response: Response) -> None:
        if not browser.signed_in(request) and not admin_keys.admits(request):
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED, "sign in required", _ADMIN_UNAUTHORIZED
            )
        response.headers.update(PRIVATE)

    admin = [Depends(require_admin)]

    if dash.settings.legacy_ingest:
        write_token = dash.settings.signal_git_ops_token
        read_token = write_token or viewer.readers.get("forge-ci", "")
        git_ops_state = GitOpsState(
            SignalGitOpsClient(
                dash.settings.signal_url,
                read_token=read_token,
                write_token=write_token,
            ),
            on_hydrated=lambda: _publish_git_ops_event(dash, dash.clock()),
        )

    artifacts = ArtifactsClient(
        dash.settings.artifacts_url,
        dash.settings.artifacts_admin_token,
        clock=clock,
        degraded_spool_pct_fn=lambda: (
            dash.signal_pool.dashboard_settings(dash.settings).artifact_spool_degraded_pct
        ),
    )

    @app.get("/api/artifacts/status")
    async def artifacts_status(request: Request, response: Response) -> ArtifactCacheStatus:
        if viewer.orgs(request):
            response.headers.update(PRIVATE)
        else:
            await require_admin(request, response)
        return await artifacts.get_status()

    _install_legacy_routes(app, dash, browser, git_ops_state, admin)
    install_settings(
        app,
        viewer=viewer,
        browser=browser,
        admin=admin,
        signal_url=dash.settings.signal_url,
        host_ids_fn=lambda: [h.id for h in dash.configured_hosts],
        signal_pool=dash.signal_pool,
    )
    install_attestation_stats(app, admin)
    install_operator(app, viewer, static_dir, artifacts=artifacts)
    install_run_views(app, static_dir, viewer, admin_keys.admits)
    install_tenant(app, viewer, static_dir)
    if static_dir is not None:
        _install_static_routes(app, dash, browser, viewer, static_dir)
    return app, dash


def app_factory() -> FastAPI:
    """Entry point for ``uvicorn --factory``."""
    app, _ = create_app()
    return app
