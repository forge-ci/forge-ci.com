"""Contracts for the authenticated Forge CI attestation stats proxy."""

from __future__ import annotations

import secrets
from typing import TYPE_CHECKING

import httpx2
import pytest
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.attestation_stats import CompletedAttestation, Distribution, OutcomeKind, Stats
from forge_dash.browser_login import BrowserLogin

if TYPE_CHECKING:
    from fastapi import Request


def signed_in(_browser: BrowserLogin, _request: Request) -> bool:
    return True


def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
    return False


def test_attestation_stats_require_sign_in(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    app, _ = create_app()
    assert TestClient(app).get("/api/attestation-stats").status_code == 401


def test_unconfigured_attestation_service_is_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    monkeypatch.delenv("FORGE_ATTESTATION_STATS_ORIGIN", raising=False)
    app, _ = create_app()
    assert TestClient(app).get("/api/attestation-stats").status_code == 503


@pytest.mark.parametrize("completed", [0, 2])
def test_attestation_stats_proxies_empty_and_populated_windows(
    monkeypatch: pytest.MonkeyPatch, completed: int
) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_ORIGIN", "https://stats.example.test")
    credential = secrets.token_urlsafe(32)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_READ_TOKEN", credential)
    distribution = Distribution(p50=10, p95=20) if completed else Distribution(p50=None, p95=None)
    expected = Stats(
        version=1,
        start_unix_ms=100,
        end_unix_ms=200,
        completed=completed,
        succeeded=completed,
        failed=0,
        worker_ms=distribution,
        command_ms=distribution,
        publication_ms=distribution,
    )

    def upstream(request: httpx2.Request) -> httpx2.Response:
        assert str(request.url) == "https://stats.example.test/v1/attestations/stats"
        assert request.headers["Authorization"] == f"Bearer {credential}"
        return httpx2.Response(200, json=expected.model_dump())

    async_client = httpx2.AsyncClient

    def client(*, timeout: float, follow_redirects: bool, trust_env: bool) -> httpx2.AsyncClient:
        assert not follow_redirects
        assert not trust_env
        return async_client(timeout=timeout, transport=httpx2.MockTransport(upstream))

    monkeypatch.setattr(httpx2, "AsyncClient", client)
    app, _ = create_app()
    response = TestClient(app).get("/api/attestation-stats")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "private, no-store"
    assert response.json() == expected.model_dump()


@pytest.mark.parametrize("error", [httpx2.ConnectError, httpx2.InvalidURL])
def test_attestation_stats_upstream_failure_is_unavailable(
    monkeypatch: pytest.MonkeyPatch, error: type[httpx2.ConnectError | httpx2.InvalidURL]
) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_ORIGIN", "https://stats.example.test")
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_READ_TOKEN", "test-read-token")

    async def upstream(_origin: str, _token: str) -> Stats:
        message = "offline"
        raise error(message)

    monkeypatch.setattr("forge_dash.attestation_stats.fetch_stats", upstream)
    app, _ = create_app()
    assert TestClient(app).get("/api/attestation-stats").status_code == 503


def test_attestation_stats_proxies_stage_timings_and_recent_completions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_ORIGIN", "https://stats.example.test")
    credential = secrets.token_urlsafe(32)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_READ_TOKEN", credential)
    expected = Stats(
        version=1,
        start_unix_ms=100,
        end_unix_ms=200,
        completed=1,
        succeeded=1,
        failed=0,
        worker_ms=Distribution(p50=500, p95=500),
        command_ms=Distribution(p50=400, p95=400),
        publication_ms=Distribution(p50=20, p95=20),
        lock_ms=Distribution(p50=5, p95=5),
        preparation_ms=Distribution(p50=45, p95=45),
        postprocessing_ms=Distribution(p50=50, p95=50),
        recent=[
            CompletedAttestation(
                worker="dell-fsx3mn2",
                session="a" * 32,
                action="cargo-clippy",
                target="x86_64-unknown-linux-gnu",
                repo="forge-ci/soldr",
                branch="main",
                commit="abcdef0123456789abcdef0123456789abcdef01",
                exit_code=0,
                started_unix_ms=150,
                finished_unix_ms=650,
                worker_ms=500,
                command_ms=400,
                publication_ms=20,
                lock_ms=5,
                preparation_ms=45,
                postprocessing_ms=50,
            )
        ],
    )

    def upstream(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=expected.model_dump())

    async_client = httpx2.AsyncClient

    def client(*, timeout: float, follow_redirects: bool, trust_env: bool) -> httpx2.AsyncClient:
        assert not follow_redirects
        assert not trust_env
        return async_client(timeout=timeout, transport=httpx2.MockTransport(upstream))

    monkeypatch.setattr(httpx2, "AsyncClient", client)
    app, _ = create_app()
    response = TestClient(app).get("/api/attestation-stats")
    assert response.status_code == 200
    assert response.json() == expected.model_dump()


def test_attestation_stats_proxies_outcome_classification_and_accepts_legacy_payloads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_ORIGIN", "https://stats.example.test")
    credential = secrets.token_urlsafe(32)
    monkeypatch.setenv("FORGE_ATTESTATION_STATS_READ_TOKEN", credential)

    classified = Stats(
        version=1,
        start_unix_ms=100,
        end_unix_ms=200,
        completed=3,
        succeeded=1,
        failed=2,
        worker_faults=1,
        command_failures=1,
        worker_ms=Distribution(p50=1500, p95=3000),
        command_ms=Distribution(p50=1200, p95=2500),
        publication_ms=Distribution(p50=20, p95=40),
        recent=[
            CompletedAttestation(
                worker="dell-fsx3mn2",
                session="a" * 32,
                action="lint",
                repo="zackees/soldr",
                exit_code=0,
                outcome_kind=OutcomeKind.OK,
                started_unix_ms=150,
                finished_unix_ms=1650,
                worker_ms=1500,
                command_ms=1200,
                publication_ms=20,
            ),
            CompletedAttestation(
                worker="dell-fsx3mn2",
                session="b" * 32,
                action="lint",
                repo="zackees/soldr",
                exit_code=101,
                outcome_kind=OutcomeKind.COMMAND_FAILED,
                started_unix_ms=160,
                finished_unix_ms=1760,
                worker_ms=1600,
                command_ms=1300,
                publication_ms=20,
            ),
            CompletedAttestation(
                worker="dell-fsx3mn2",
                session="c" * 32,
                action="lint",
                repo="zackees/soldr",
                exit_code=1,
                outcome_kind=OutcomeKind.WORKER_FAULT,
                started_unix_ms=170,
                finished_unix_ms=3170,
                worker_ms=3000,
                command_ms=2500,
                publication_ms=40,
            ),
        ],
    )

    legacy_raw: dict[str, object] = {
        "version": 1,
        "start_unix_ms": 100,
        "end_unix_ms": 200,
        "completed": 1,
        "succeeded": 0,
        "failed": 1,
        "worker_ms": {"p50": 500, "p95": 500},
        "command_ms": {"p50": 400, "p95": 400},
        "publication_ms": {"p50": 20, "p95": 20},
        "recent": [
            {
                "worker": "dell-fsx3mn2",
                "session": "d" * 32,
                "action": "cargo-clippy",
                "exit_code": 101,
                "started_unix_ms": 150,
                "worker_ms": 500,
                "command_ms": 400,
                "publication_ms": 20,
            }
        ],
    }

    payloads: list[dict[str, object]] = [classified.model_dump(mode="json"), legacy_raw]

    def upstream(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=payloads.pop(0))

    async_client = httpx2.AsyncClient

    def client(*, timeout: float, follow_redirects: bool, trust_env: bool) -> httpx2.AsyncClient:
        assert not follow_redirects
        assert not trust_env
        return async_client(timeout=timeout, transport=httpx2.MockTransport(upstream))

    monkeypatch.setattr(httpx2, "AsyncClient", client)
    app, _ = create_app()
    test_client = TestClient(app)

    classified_resp = test_client.get("/api/attestation-stats")
    assert classified_resp.status_code == 200
    assert classified_resp.json() == classified.model_dump(mode="json")

    legacy_resp = test_client.get("/api/attestation-stats")
    assert legacy_resp.status_code == 200
    legacy_parsed = Stats.model_validate(legacy_resp.json())
    assert legacy_parsed.worker_faults is None
    assert legacy_parsed.command_failures is None
    assert legacy_parsed.recent[0].outcome_kind is None
