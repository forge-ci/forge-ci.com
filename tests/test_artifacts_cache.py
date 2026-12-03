"""Tests for Artifact Cache observability client, operator janitor, and log telemetry."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, cast, final

import httpx2
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.artifacts_client import ArtifactsClient
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.run_views import (
    augment_log_response_with_transfers,
    extract_artifact_transfers_from_log_payload,
    parse_artifact_transfer_line,
)
from forge_dash.viewer import SESSION_COOKIE, Viewer

if TYPE_CHECKING:
    import pytest

_ORIGIN = {"Origin": "https://forge-ci.com"}
_ADMIN_TOKEN = "artifact-admin-secret-fixture"  # noqa: S105
_ARTIFACTS_URL = "https://artifacts.forge-ci.test"


@final
class _Clock:
    def __init__(self, start: float = 1_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now


def _signed_in(_browser: BrowserLogin, _request: object) -> bool:
    return True


def _signed_out(_browser: BrowserLogin, _request: object) -> bool:
    return False


def _operator_client(
    monkeypatch: pytest.MonkeyPatch,
    *,
    actor: int = 42,
    artifacts_url: str = _ARTIFACTS_URL,
    artifacts_admin_token: str = _ADMIN_TOKEN,
    clock: _Clock | None = None,
) -> TestClient:
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"forge-ci":"viewer-fixture"}')
    monkeypatch.setenv("FORGE_OPERATOR_IDS", "42")
    monkeypatch.setenv("FORGE_SIGNAL_OPERATOR_TOKENS", '{"42":"routing-fixture"}')
    now_fn = clock if clock is not None else _Clock(100.0)
    viewer = Viewer.from_env(now_fn)
    settings = Settings(
        artifacts_url=artifacts_url,
        artifacts_admin_token=artifacts_admin_token,
    )
    app, _ = create_app(settings, clock=now_fn)
    return TestClient(
        app,
        base_url="https://forge-ci.com",
        cookies={SESSION_COOKIE: viewer.seal("viewer", f"{actor}:forge-ci", 1000)},
    )


def test_artifacts_status_requires_authentication(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_out)
    app, _ = create_app(Settings())
    with TestClient(app, base_url="https://forge-ci.com") as client:
        assert client.get("/api/artifacts/status").status_code == 401


def test_artifacts_status_unconfigured_returns_clean_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)
    clock = _Clock(500.0)
    app, _ = create_app(Settings(), clock=clock)
    with TestClient(app, base_url="https://forge-ci.com") as client:
        response = client.get("/api/artifacts/status")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    body = cast("dict[str, object]", response.json())
    assert body["configured"] is False
    assert body["reachable"] is False
    assert body["status"] == "unconfigured"
    assert body["error"] is None
    assert body["service_url"] is None
    assert body["fetched_at"] == 500.0


def test_artifacts_status_summary_caching_and_no_token_leak(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []
    summary_payload: dict[str, object] = {
        "status": "online",
        "uptime_secs": 3600,
        "active_entries": 14,
        "active_stream_leases": 3,
        "spool_bytes_live": 1_500_000_000,
        "spool_disk_total_bytes": 10_000_000_000,
        "spool_disk_used_bytes": 2_500_000_000,
        "spool_disk_free_bytes": 7_500_000_000,
        "spool_utilization_pct": 25.0,
        "max_r2_bytes": 8 * 1024**3,
        "r2_bytes_used": 3 * 1024**3,
        "r2_ttl_secs": 86_400,
        "counters": {
            "uploads_started": 120,
            "uploads_completed": 118,
            "uploads_failed": 2,
            "stream_leases_granted": 90,
            "r2_redirects_granted": 30,
            "bytes_uploaded_total": 40_000_000_000,
            "bytes_streamed_total": 31_000_000_000,
            "r2_commit_errors": 1,
        },
        "last_janitor_sweep": {
            "dry_run": False,
            "r2_objects_scanned": 240,
            "r2_expired_deleted": 12,
            "r2_budget_evicted": 4,
            "spools_unlinked": 2,
            "warnings": [],
        },
        "alerts": [],
    }

    def respond(request: httpx2.Request) -> httpx2.Response:
        calls.append(request.url.path)
        assert request.url.path == "/v1/admin/summary"
        assert request.headers["Authorization"] == f"Bearer {_ADMIN_TOKEN}"
        return httpx2.Response(200, json=summary_payload)

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)
    clock = _Clock(1_000.0)
    app, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=_ADMIN_TOKEN),
        clock=clock,
    )
    with TestClient(app, base_url="https://forge-ci.com") as client:
        first = client.get("/api/artifacts/status")
        assert first.status_code == 200
        assert _ADMIN_TOKEN not in first.text
        data = cast("dict[str, object]", first.json())
        assert data["configured"] is True
        assert data["reachable"] is True
        assert data["status"] == "online"
        assert data["active_entries"] == 14
        assert data["active_stream_leases"] == 3
        assert data["spool_utilization_pct"] == 25.0
        assert data["max_r2_bytes"] == 8 * 1024**3
        assert data["r2_bytes_used"] == 3 * 1024**3
        counters = cast("dict[str, int]", data["counters"])
        assert counters["stream_leases_granted"] == 90
        assert counters["r2_redirects_granted"] == 30
        assert counters["direct_r2_uploads_completed"] == 0
        assert counters["direct_r2_bytes_uploaded"] == 0
        assert counters["direct_r2_fallbacks_to_relay"] == 0
        assert data["process_rss_bytes"] is None

        # Within 10s TTL -> served from cache without hitting upstream again.
        clock.now += 5.0
        second = client.get("/api/artifacts/status")
        assert second.status_code == 200
        assert len(calls) == 1

        # After 10s TTL -> refreshes from upstream.
        clock.now += 6.0
        third = client.get("/api/artifacts/status")
        assert third.status_code == 200
        assert len(calls) == 2


def test_artifacts_status_falls_back_to_healthz_on_404_and_without_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    paths: list[str] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        paths.append(request.url.path)
        if request.url.path == "/v1/admin/summary":
            return httpx2.Response(404)
        assert request.url.path == "/healthz"
        assert "Authorization" not in request.headers
        return httpx2.Response(200, json={"ok": True, "uptime_secs": 42, "active_entries": 2})

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)

    # Case 1: admin token set, summary returns 404 -> falls back to /healthz.
    app_with_token, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=_ADMIN_TOKEN),
        clock=_Clock(100.0),
    )
    with TestClient(app_with_token) as client:
        res = client.get("/api/artifacts/status")
    assert res.status_code == 200
    body = cast("dict[str, object]", res.json())
    assert body["reachable"] is True
    assert body["status"] == "online"
    assert body["uptime_secs"] == 42.0
    assert paths == ["/v1/admin/summary", "/healthz"]

    # Case 2: admin token unset -> skips /v1/admin/summary and calls /healthz directly.
    paths.clear()
    app_no_token, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=""),
        clock=_Clock(200.0),
    )
    with TestClient(app_no_token) as client:
        res2 = client.get("/api/artifacts/status")
    assert res2.status_code == 200
    assert paths == ["/healthz"]


def test_artifacts_status_unreachable_and_alerts_degraded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(_request: httpx2.Request) -> httpx2.Response:
        msg = f"connect failed with {_ADMIN_TOKEN}"
        raise httpx2.ConnectError(msg)

    def make_failing_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(fail))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_failing_client)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)
    app, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=_ADMIN_TOKEN),
        clock=_Clock(300.0),
    )
    with TestClient(app) as client:
        res = client.get("/api/artifacts/status")
    assert res.status_code == 200
    assert _ADMIN_TOKEN not in res.text
    body = cast("dict[str, object]", res.json())
    assert body["configured"] is True
    assert body["reachable"] is False
    assert body["status"] == "degraded"
    assert body["error"] == "Unable to reach artifact cache relay."

    # Alerts mark reachable service as degraded.
    def alert_summary(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={
                "status": "online",
                "spool_utilization_pct": 40.0,
                "alerts": [
                    "stalled_stream_leases",
                    {
                        "code": "r2_budget_near_cap",
                        "severity": "critical",
                        "message": "R2 usage exceeded 90% of 8 GiB cap",
                    },
                ],
            },
        )

    def make_alert_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(alert_summary))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_alert_client)
    app_alert, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=_ADMIN_TOKEN),
        clock=_Clock(400.0),
    )
    with TestClient(app_alert) as client:
        res_alert = client.get("/api/artifacts/status")
    data = cast("dict[str, object]", res_alert.json())
    assert data["reachable"] is True
    assert data["status"] == "degraded"
    alerts = cast("list[dict[str, str]]", data["alerts"])
    assert [a["code"] for a in alerts] == ["stalled_stream_leases", "r2_budget_near_cap"]


def test_operator_janitor_auth_and_sweep_execution(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    seen: list[tuple[str, str, dict[str, object]]] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        if request.url.path == "/v1/admin/summary":
            return httpx2.Response(200, json={"status": "online", "active_entries": 5})
        assert request.url.path == "/v1/admin/janitor/sweep"
        assert request.headers["Authorization"] == f"Bearer {_ADMIN_TOKEN}"
        dry_run_query = request.url.params["dry_run"]
        payload = cast("dict[str, object]", json.loads(request.content))
        seen.append((request.method, dry_run_query, payload))
        is_dry = dry_run_query == "true"
        return httpx2.Response(
            200,
            json={
                "dry_run": is_dry,
                "r2_objects_scanned": 50,
                "r2_expired_deleted": 7,
                "r2_budget_evicted": 3,
                "spools_unlinked": 2,
                "warnings": ["orphan spool skipped"] if is_dry else [],
            },
        )

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)

    # Non-operator viewer is rejected with 403.
    with _operator_client(monkeypatch, actor=17) as viewer_client:
        assert (
            viewer_client.post(
                "/api/operator/artifacts/janitor",
                headers=_ORIGIN,
                json={"dry_run": True},
            ).status_code
            == 403
        )
        # Viewer CAN read status.
        assert viewer_client.get("/api/artifacts/status").status_code == 200

    # Operator without Origin header is rejected with 403.
    with _operator_client(monkeypatch, actor=42) as op_client:
        assert (
            op_client.post("/api/operator/artifacts/janitor", json={"dry_run": True}).status_code
            == 403
        )

        # Dry-run sweep succeeds.
        dry = op_client.post(
            "/api/operator/artifacts/janitor",
            headers=_ORIGIN,
            json={"dry_run": True},
        )
        assert dry.status_code == 200
        assert _ADMIN_TOKEN not in dry.text
        dry_body = cast("dict[str, object]", dry.json())
        assert dry_body["dry_run"] is True
        assert dry_body["r2_objects_scanned"] == 50
        assert dry_body["r2_expired_deleted"] == 7
        assert dry_body["r2_budget_evicted"] == 3
        assert dry_body["spools_unlinked"] == 2
        assert dry_body["warnings"] == ["orphan spool skipped"]

        # Live sweep succeeds and emits audit log without token.
        live = op_client.post(
            "/api/operator/artifacts/janitor",
            headers=_ORIGIN,
            json={"dry_run": False},
        )
        assert live.status_code == 200
        live_body = cast("dict[str, object]", live.json())
        assert live_body["dry_run"] is False
        assert live_body["warnings"] == []

    assert seen == [
        ("POST", "true", {"dry_run": True}),
        ("POST", "false", {"dry_run": False}),
    ]
    audit_logs = [rec.getMessage() for rec in caplog.records if "artifact_janitor_sweep" in rec.msg]
    assert len(audit_logs) == 2
    assert all(_ADMIN_TOKEN not in msg for msg in audit_logs)


def test_operator_janitor_unconfigured_and_upstream_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with _operator_client(
        monkeypatch, actor=42, artifacts_url="", artifacts_admin_token=""
    ) as op_client:
        res = op_client.post(
            "/api/operator/artifacts/janitor",
            headers=_ORIGIN,
            json={"dry_run": True},
        )
        assert res.status_code == 503

    def fail_500(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(500, text="internal failure")

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(fail_500))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)
    with _operator_client(monkeypatch, actor=42) as op_client:
        res = op_client.post(
            "/api/operator/artifacts/janitor",
            headers=_ORIGIN,
            json={"dry_run": False},
        )
        assert res.status_code == 502
        assert _ADMIN_TOKEN not in res.text


def test_live_janitor_sweep_invalidates_cached_status(monkeypatch: pytest.MonkeyPatch) -> None:
    summary_calls = 0

    def respond(request: httpx2.Request) -> httpx2.Response:
        nonlocal summary_calls
        if request.url.path == "/v1/admin/summary":
            summary_calls += 1
            return httpx2.Response(200, json={"status": "online", "active_entries": summary_calls})
        return httpx2.Response(200, json={"dry_run": False, "r2_objects_scanned": 1})

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)
    clock = _Clock(100.0)
    client = ArtifactsClient(_ARTIFACTS_URL, _ADMIN_TOKEN, clock=clock)

    async def exercise() -> tuple[int | None, int | None, int | None]:
        first = await client.get_status()
        await client.trigger_janitor_sweep(dry_run=True)
        still_cached = await client.get_status()
        await client.trigger_janitor_sweep(dry_run=False)
        refreshed = await client.get_status()
        return first.active_entries, still_cached.active_entries, refreshed.active_entries

    first_n, cached_n, refreshed_n = asyncio.run(exercise())
    assert (first_n, cached_n, refreshed_n) == (1, 1, 2)


def test_parse_artifact_transfer_telemetry_and_log_enrichment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    line = (
        "2026-12-01T12:00:00Z [forge-artifact] mode=stream-spool "
        'key="build linux" handoff_ms=18.5 bytes=1048576 sha256_ok=true'
    )
    parsed = parse_artifact_transfer_line(line)
    assert parsed is not None
    assert parsed.mode == "stream-spool"
    assert parsed.key == "build linux"
    assert parsed.handoff_ms == 18.5
    assert parsed.bytes == 1_048_576
    assert parsed.sha256_ok is True

    assert parse_artifact_transfer_line("ordinary log output") is None
    assert parse_artifact_transfer_line("[forge-artifact] informational only") is None

    # Across chunk boundaries:
    payload = {
        "chunks": [
            {"offset": 0, "data": "starting build\n[forge-artifact] mode=redirect-r2 "},
            {
                "offset": 46,
                "data": (
                    "key=cargo-bin handoff_ms=112 bytes=5242880 sha256_ok=true\n"
                    "[forge-artifact] mode=fallback key=docs handoff_ms=410 bytes=4096 "
                    "sha256_ok=false\n"
                ),
            },
        ],
        "next": 200,
        "eof": True,
    }
    transfers = extract_artifact_transfers_from_log_payload(payload)
    assert len(transfers) == 2
    assert transfers[0].mode == "redirect-r2"
    assert transfers[0].key == "cargo-bin"
    assert transfers[0].bytes == 5_242_880
    assert transfers[1].mode == "fallback"
    assert transfers[1].sha256_ok is False

    # Plain log payload without marker is left untouched.
    plain = b'{"chunks":[{"offset":0,"data":"hello\\n"}],"next":6,"eof":true}'
    assert augment_log_response_with_transfers(plain) == plain

    # End-to-end via /api/run-views/{org}/jobs/{id}/log proxy.
    def signal_respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v2/jobs/99/log"
        return httpx2.Response(200, json=payload)

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(signal_respond))

    monkeypatch.setattr("forge_dash.run_views.http_client", make_client)
    with _operator_client(monkeypatch, actor=17) as viewer_client:
        res = viewer_client.get("/api/run-views/forge-ci/jobs/99/log?from=0")
    assert res.status_code == 200
    body = cast("dict[str, object]", res.json())
    enriched = cast("list[dict[str, object]]", body["artifact_transfers"])
    assert len(enriched) == 2
    assert enriched[0]["mode"] == "redirect-r2"
    assert enriched[0]["handoff_ms"] == 112.0
    assert enriched[1]["mode"] == "fallback"
    assert enriched[1]["sha256_ok"] is False


def test_artifacts_status_parses_direct_r2_counters_and_process_rss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload: dict[str, object] = {
        "status": "online",
        "uptime_secs": 900,
        "active_entries": 4,
        "process_rss_bytes": 42 * 1024 * 1024,
        "counters": {
            "uploads_started": 50,
            "uploads_completed": 48,
            "uploads_failed": 2,
            "stream_leases_granted": 20,
            "r2_redirects_granted": 28,
            "bytes_uploaded_total": 10_000_000_000,
            "bytes_streamed_total": 2_000_000_000,
            "r2_commit_errors": 0,
            "direct_r2_uploads_completed": 36,
            "direct_r2_bytes_uploaded": 8_500_000_000,
            "direct_r2_fallbacks_to_relay": 3,
        },
    }

    def respond(request: httpx2.Request) -> httpx2.Response:
        assert request.url.path == "/v1/admin/summary"
        return httpx2.Response(200, json=payload)

    def make_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_client)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)
    app, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=_ADMIN_TOKEN),
        clock=_Clock(2_000.0),
    )
    with TestClient(app, base_url="https://forge-ci.com") as client:
        res = client.get("/api/artifacts/status")
    assert res.status_code == 200
    data = cast("dict[str, object]", res.json())
    assert data["process_rss_bytes"] == 42 * 1024 * 1024
    counters = cast("dict[str, int]", data["counters"])
    assert counters["direct_r2_uploads_completed"] == 36
    assert counters["direct_r2_bytes_uploaded"] == 8_500_000_000
    assert counters["direct_r2_fallbacks_to_relay"] == 3

    # Healthz fallback also preserves process_rss_bytes when reported.
    def healthz_respond(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={"ok": True, "uptime_secs": 12, "process_rss_bytes": 64 * 1024 * 1024},
        )

    def make_healthz_client(**_kwargs: object) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(transport=httpx2.MockTransport(healthz_respond))

    monkeypatch.setattr("forge_dash.artifacts_client.http_client", make_healthz_client)
    app_hz, _ = create_app(
        Settings(artifacts_url=_ARTIFACTS_URL, artifacts_admin_token=""),
        clock=_Clock(2_100.0),
    )
    with TestClient(app_hz, base_url="https://forge-ci.com") as client:
        res_hz = client.get("/api/artifacts/status")
    assert res_hz.status_code == 200
    data_hz = cast("dict[str, object]", res_hz.json())
    assert data_hz["process_rss_bytes"] == 64 * 1024 * 1024


def test_parse_artifact_transfer_lines_for_lan_peer_and_direct_r2() -> None:
    for mode in ("local-lan", "peer-lan", "direct-r2"):
        line = (
            f"[forge-artifact] mode={mode} key=dist-x64 "
            "handoff_ms=4.2 bytes=10485760 sha256_ok=true"
        )
        parsed = parse_artifact_transfer_line(line)
        assert parsed is not None
        assert parsed.mode == mode
        assert parsed.key == "dist-x64"
        assert parsed.handoff_ms == 4.2
        assert parsed.bytes == 10_485_760
        assert parsed.sha256_ok is True
