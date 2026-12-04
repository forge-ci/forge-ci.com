"""Warm-start hydration, singleflight pull fallback, and async Signal mirroring for GitOps."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from http import HTTPStatus
from time import monotonic
from typing import TYPE_CHECKING, final

import httpx2
from pydantic import ValidationError

from forge_dash.git_ops import (
    ActionsSnapshot,
    GitOpsFeed,
    HostedRunnerEvent,
    correlate_runner_events,
)
from forge_dash.git_ops_history_store import RollingDurationStore

if TYPE_CHECKING:
    from collections.abc import Callable

_log = logging.getLogger("forge_dash.git_ops_store")

PULL_TIMEOUT_S = 2.5
MIRROR_TIMEOUT_S = 5.0
RETRY_BACKOFF_S = 5.0
RECENT_EVENTS_LIMIT = 200
SNAPSHOT_PATH = "/v1/git-ops/snapshot"
RUNNER_EVENTS_PATH = "/v1/git-ops/runner-events"


@final
class SignalGitOpsClient:
    """Authenticated HTTP client for Signal's central durable GitOps endpoints."""

    def __init__(
        self,
        base_url: str,
        *,
        read_token: str = "",
        write_token: str = "",
        pull_timeout_s: float = PULL_TIMEOUT_S,
        mirror_timeout_s: float = MIRROR_TIMEOUT_S,
    ) -> None:
        self.base_url = base_url.strip().rstrip("/")
        self.read_token = read_token.strip()
        self.write_token = write_token.strip()
        self.pull_timeout_s = pull_timeout_s
        self.mirror_timeout_s = mirror_timeout_s

    @property
    def can_read(self) -> bool:
        return bool(self.base_url and self.read_token)

    @property
    def can_write(self) -> bool:
        return bool(self.base_url and self.write_token)

    async def fetch_snapshot(self) -> GitOpsFeed | None:
        if not self.can_read:
            return None
        url = f"{self.base_url}{SNAPSHOT_PATH}"
        try:
            async with httpx2.AsyncClient(
                timeout=self.pull_timeout_s, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.get(
                    url, headers={"Authorization": f"Bearer {self.read_token}"}
                )
        except httpx2.HTTPError as exc:
            _log.warning("signal_git_ops_pull_failed error=%s", type(exc).__name__)
            return None
        if response.status_code != HTTPStatus.OK:
            _log.warning("signal_git_ops_pull_failed status=%d", response.status_code)
            return None
        try:
            return GitOpsFeed.model_validate_json(response.content)
        except ValidationError as exc:
            _log.warning("signal_git_ops_pull_invalid error=%s", type(exc).__name__)
            return None

    async def push_snapshot(self, snapshot: ActionsSnapshot) -> bool:
        if not self.can_write:
            return False
        url = f"{self.base_url}{SNAPSHOT_PATH}"
        try:
            async with httpx2.AsyncClient(
                timeout=self.mirror_timeout_s, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.post(
                    url,
                    content=snapshot.model_dump_json().encode(),
                    headers={
                        "Authorization": f"Bearer {self.write_token}",
                        "Content-Type": "application/json",
                    },
                )
        except httpx2.HTTPError as exc:
            _log.warning("signal_git_ops_mirror_snapshot_failed error=%s", type(exc).__name__)
            return False
        if response.status_code not in {200, 204}:
            _log.warning("signal_git_ops_mirror_snapshot_failed status=%d", response.status_code)
            return False
        return True

    async def push_runner_event(self, event: HostedRunnerEvent) -> bool:
        if not self.can_write:
            return False
        url = f"{self.base_url}{RUNNER_EVENTS_PATH}"
        try:
            async with httpx2.AsyncClient(
                timeout=self.mirror_timeout_s, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.post(
                    url,
                    content=event.model_dump_json().encode(),
                    headers={
                        "Authorization": f"Bearer {self.write_token}",
                        "Content-Type": "application/json",
                    },
                )
        except httpx2.HTTPError as exc:
            _log.warning("signal_git_ops_mirror_event_failed error=%s", type(exc).__name__)
            return False
        if response.status_code not in {200, 204}:
            _log.warning("signal_git_ops_mirror_event_failed status=%d", response.status_code)
            return False
        return True


@final
class GitOpsState:
    """In-memory cache of GitOps actions & runner events backed by Signal hydration."""

    def __init__(
        self,
        client: SignalGitOpsClient,
        *,
        recent_events: int = RECENT_EVENTS_LIMIT,
        retry_backoff_s: float = RETRY_BACKOFF_S,
        mono: Callable[[], float] = monotonic,
        on_hydrated: Callable[[], None] | None = None,
    ) -> None:
        self.client = client
        self.actions: ActionsSnapshot | None = None
        self.history_store = RollingDurationStore()
        self.events: dict[tuple[str, str], HostedRunnerEvent] = {}
        self.recent_events = recent_events
        self.retry_backoff_s = retry_backoff_s
        self._mono = mono
        self._on_hydrated = on_hydrated
        self._pull_lock = asyncio.Lock()
        self._next_retry_at = 0.0
        self._tasks: set[asyncio.Task[None]] = set()

    def apply_snapshot(self, snapshot: ActionsSnapshot) -> bool:
        self.history_store.record_snapshot(snapshot)
        if self.actions is None or snapshot.observed_at > self.actions.observed_at:
            self.actions = snapshot
            self._next_retry_at = 0.0
            return True
        return False

    def apply_runner_event(self, event: HostedRunnerEvent) -> None:
        self.events[(event.host, event.id)] = event
        while len(self.events) > self.recent_events:
            oldest = min(self.events, key=lambda key: self.events[key].observed_at)
            del self.events[oldest]

    def apply_feed(self, feed: GitOpsFeed) -> bool:
        updated = False
        if feed.actions is not None:
            updated |= self.apply_snapshot(feed.actions)
        for event in feed.runner_events:
            self.apply_runner_event(event)
            updated = True
        return updated

    def feed(self, *, now: float | None = None) -> GitOpsFeed:
        ordered = sorted(self.events.values(), key=lambda event: event.observed_at, reverse=True)
        return GitOpsFeed(
            now=now,
            actions=self.actions,
            runner_events=correlate_runner_events(self.actions, ordered),
        )

    async def hydrate(self, *, force: bool = False) -> bool:
        """Pull GitOps state from Signal using singleflight coalescing."""
        if not self.client.can_read:
            return False
        async with self._pull_lock:
            if not force and self.actions is not None:
                return True
            now = self._mono()
            if not force and now < self._next_retry_at:
                return False
            feed = await self.client.fetch_snapshot()
            if feed is None:
                self._next_retry_at = self._mono() + self.retry_backoff_s
                return False
            if self.apply_feed(feed) and self._on_hydrated is not None:
                self._on_hydrated()
            if self.actions is None:
                self._next_retry_at = self._mono() + self.retry_backoff_s
            else:
                self._next_retry_at = 0.0
            return self.actions is not None or bool(self.events)

    async def ensure_hydrated(self) -> None:
        if self.actions is not None:
            return
        await self.hydrate(force=False)

    def schedule_mirror_snapshot(self, snapshot: ActionsSnapshot) -> None:
        if not self.client.can_write:
            return
        task: asyncio.Task[None] = asyncio.create_task(self._mirror_snapshot(snapshot))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def schedule_mirror_runner_event(self, event: HostedRunnerEvent) -> None:
        if not self.client.can_write:
            return
        task: asyncio.Task[None] = asyncio.create_task(self._mirror_runner_event(event))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _mirror_snapshot(self, snapshot: ActionsSnapshot) -> None:
        with contextlib.suppress(Exception):
            await self.client.push_snapshot(snapshot)

    async def _mirror_runner_event(self, event: HostedRunnerEvent) -> None:
        with contextlib.suppress(Exception):
            await self.client.push_runner_event(event)

    async def aclose(self) -> None:
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
