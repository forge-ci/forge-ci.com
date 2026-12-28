"""Tests for GitOps warm-start hydration, singleflight fallback, mirroring, and SSE invalidation."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import TYPE_CHECKING, Self, cast

import httpx2
from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.git_ops import (
    ActionsSnapshot,
    GitOpsFeed,
    HostedRunnerEvent,
    JobsFeed,
    RunnerEventPhase,
)
from forge_dash.git_ops_pool import SignalPool
from forge_dash.git_ops_store import GitOpsState, SignalGitOpsClient

if TYPE_CHECKING:
    import pytest
    from fastapi import Request

NOW = 1_795_580_200.0
ADMIN_KEY = "admin-droplet-key"
DELL_KEY = "dell-jw22zc3-key"
SIGNAL_TOKEN = "signal-gitops-token"  # noqa: S105


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _signed_in(_browser: BrowserLogin, _request: Request) -> bool:
    return True


def _sample_snapshot(observed_at: float = NOW - 15.0) -> ActionsSnapshot:
    return ActionsSnapshot.model_validate(
        {
            "observed_at": observed_at,
            "repositories": [
                {
                    "name": "forge-ci/soldr",
                    "observed_at": observed_at,
                    "partial": False,
                    "jobs": [
                        {
                            "id": 42,
                            "run_id": 7,
                            "attempt": 1,
                            "workflow": "CI",
                            "title": "Check PR",
                            "branch": "main",
                            "name": "test",
                            "status": "in_progress",
                            "conclusion": None,
                            "runner": "dell-jw22zc3-dyn-forge-ci-1",
                            "runner_name": "dell-jw22zc3-dyn-forge-ci-1",
                            "placement": "Dell",
                            "created_at": observed_at - 30.0,
                            "started_at": observed_at - 10.0,
                            "completed_at": None,
                            "steps": [["Run tests", "in_progress", None]],
                        }
                    ],
                }
            ],
        }
    )


def _sample_runner_event(observed_at: float = NOW - 5.0) -> HostedRunnerEvent:
    return HostedRunnerEvent(
        id="cursor-1",
        host="dell-jw22zc3",
        runner="dyn-forge-ci-1",
        job="test",
        phase=RunnerEventPhase.STARTED,
        result=None,
        observed_at=observed_at,
    )


async def _no_pool(_pool: SignalPool) -> None:
    return None


def test_lifespan_startup_hydrates_git_ops_from_signal(monkeypatch: pytest.MonkeyPatch) -> None:
    expected_snapshot = _sample_snapshot()
    expected_feed = GitOpsFeed(
        actions=expected_snapshot,
        runner_events=[_sample_runner_event()],
    )
    pulls = 0

    async def fake_fetch(_client: SignalGitOpsClient) -> GitOpsFeed:
        nonlocal pulls
        pulls += 1
        return expected_feed

    monkeypatch.setattr(SignalGitOpsClient, "fetch_snapshot", fake_fetch)
    monkeypatch.setattr(SignalPool, "_fetch", _no_pool)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)

    settings = Settings(
        legacy_ingest=True,
        token_hashes={"admin-droplet": _hash(ADMIN_KEY)},
        signal_url="https://signal.forge-ci.com",
        signal_git_ops_token=SIGNAL_TOKEN,
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    with TestClient(app) as client:
        assert pulls == 1
        feed = GitOpsFeed.model_validate_json(client.get("/api/git-ops").content)
        assert feed.actions is not None
        assert feed.actions.observed_at == expected_snapshot.observed_at
        assert len(feed.runner_events) == 1
        assert feed.runner_events[0].id == "cursor-1"

        jobs = JobsFeed.model_validate_json(client.get("/api/git-ops/jobs").content)
        assert jobs.observed_at == expected_snapshot.observed_at
        assert len(jobs.jobs) == 1
        # Already hydrated at boot; no redundant Signal pull on requests.
        assert pulls == 1


def test_fail_open_when_signal_returns_404_and_lazy_retry_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(SignalPool, "_fetch", _no_pool)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)

    calls = 0

    class FakeAsyncClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, _url: str, *, headers: dict[str, str]) -> httpx2.Response:
            nonlocal calls
            calls += 1
            assert headers["Authorization"] == f"Bearer {SIGNAL_TOKEN}"
            return httpx2.Response(404, content=b'{"error":"not found"}')

    monkeypatch.setattr(httpx2, "AsyncClient", FakeAsyncClient)

    settings = Settings(
        legacy_ingest=True,
        token_hashes={"admin-droplet": _hash(ADMIN_KEY)},
        signal_url="https://signal.forge-ci.com",
        signal_git_ops_token=SIGNAL_TOKEN,
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    with TestClient(app) as client:
        # Startup failed open on 404.
        assert calls == 1
        first = GitOpsFeed.model_validate_json(client.get("/api/git-ops").content)
        assert first.actions is None
        assert first.runner_events == []
        # Negative-cache backoff prevented immediate re-pull inside 5s window.
        assert calls == 1


def test_singleflight_coalesces_concurrent_pulls_and_retries_after_backoff() -> None:
    now = 100.0
    attempts = 0
    expected = GitOpsFeed(actions=_sample_snapshot(), runner_events=[_sample_runner_event()])

    client = SignalGitOpsClient("https://signal.forge-ci.com", read_token=SIGNAL_TOKEN)

    async def slow_fetch() -> GitOpsFeed | None:
        nonlocal attempts
        attempts += 1
        await asyncio.sleep(0.02)
        return None if attempts == 1 else expected

    client.fetch_snapshot = slow_fetch  # type: ignore[method-assign]
    state = GitOpsState(client, retry_backoff_s=5.0, mono=lambda: now)

    async def run() -> None:
        nonlocal now
        # Three concurrent callers when cold -> exactly 1 upstream fetch (fails).
        await asyncio.gather(
            state.ensure_hydrated(), state.ensure_hydrated(), state.ensure_hydrated()
        )
        assert attempts == 1
        assert state.actions is None

        # Within 5s backoff window -> no new fetch.
        now += 2.0
        await state.ensure_hydrated()
        assert attempts == 1

        # After backoff expires -> concurrent callers coalesce into 1 fetch and recover.
        now += 4.0
        await asyncio.gather(state.ensure_hydrated(), state.ensure_hydrated())
        assert attempts == 2
        assert state.actions is not None
        assert len(state.events) == 1

    asyncio.run(run())


def test_ingest_and_runner_event_broadcast_sse_and_mirror_to_signal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mirrored_snapshots: list[float] = []
    mirrored_events: list[str] = []

    async def fake_fetch(_client: SignalGitOpsClient) -> None:
        return None

    async def fake_push_snap(_client: SignalGitOpsClient, snap: ActionsSnapshot) -> bool:
        mirrored_snapshots.append(snap.observed_at)
        return True

    async def fake_push_event(_client: SignalGitOpsClient, ev: HostedRunnerEvent) -> bool:
        mirrored_events.append(ev.id)
        return True

    monkeypatch.setattr(SignalGitOpsClient, "fetch_snapshot", fake_fetch)
    monkeypatch.setattr(SignalGitOpsClient, "push_snapshot", fake_push_snap)
    monkeypatch.setattr(SignalGitOpsClient, "push_runner_event", fake_push_event)
    monkeypatch.setattr(BrowserLogin, "signed_in", _signed_in)

    settings = Settings(
        legacy_ingest=True,
        token_hashes={
            "admin-droplet": _hash(ADMIN_KEY),
            "dell-jw22zc3": _hash(DELL_KEY),
        },
        signal_url="https://signal.forge-ci.com",
        signal_git_ops_token=SIGNAL_TOKEN,
    )
    app, dash = create_app(settings, clock=lambda: NOW)
    queue = dash.store.subscribe()

    with TestClient(app) as client:
        snap = _sample_snapshot(NOW)
        assert (
            client.post(
                "/api/git-ops/ingest",
                content=snap.model_dump_json(),
                headers={"Authorization": f"Bearer {ADMIN_KEY}"},
            ).status_code
            == 204
        )
        msg1 = queue.get_nowait()
        assert msg1 is not None
        assert msg1.name == "gitops"
        payload1 = cast("dict[str, object]", json.loads(msg1.data))
        assert payload1 == {"type": "gitops", "observed_at": NOW}

        assert (
            client.post(
                "/api/git-ops/runner-event",
                json={
                    "id": "cursor-99",
                    "runner": "dyn-forge-ci-1",
                    "job": "build",
                    "phase": "finished",
                    "result": "Succeeded",
                    "observed_at": NOW + 1.0,
                },
                headers={
                    "Authorization": f"Bearer {DELL_KEY}",
                    "X-Forge-Host": "dell-jw22zc3",
                },
            ).status_code
            == 204
        )
        msg2 = queue.get_nowait()
        assert msg2 is not None
        assert msg2.name == "gitops"
        assert msg2.sequence == msg1.sequence + 1
        payload2 = cast("dict[str, object]", json.loads(msg2.data))
        assert payload2 == {"type": "gitops", "observed_at": NOW + 1.0}

    dash.store.unsubscribe(queue)
    assert mirrored_snapshots == [NOW]
    assert mirrored_events == ["cursor-99"]
