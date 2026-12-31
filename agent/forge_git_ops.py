#!/usr/bin/env python3
"""Collect Actions metadata with the admin droplet's scoped Pool Watch App."""

from __future__ import annotations

import argparse
import contextlib
import http.client
import importlib
import json
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, Self, TypedDict, cast, final

import _env
from _env import EnvKey

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence
    from http.client import HTTPResponse

Obj = dict[str, object]


@dataclass(frozen=True)
class RunQuery:
    run_limit: int = 40
    history_limit: int = 12
    window_s: int = 86400
    since_bucket_s: int = 600


RUN_QUERY = RunQuery()

COMPLETED_REFRESH_S = 180.0
RATE_LIMIT_FLOOR = 25
GITHUB_HOST = "api.github.com"
GITHUB_API = f"https://{GITHUB_HOST}"
RUN_STATES = ("in_progress", "queued", "waiting", "pending", "requested")
FINISHED = "completed"
HTTP_NOT_MODIFIED = 304
HTTP_BAD_REQUEST = 400
RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})
DEFAULT_RETRY_DELAYS: tuple[float, ...] = (1.0, 3.0, 6.0)
INGEST_URL = "https://forge-ci.com/api/git-ops/ingest"


class WatchConfig(Protocol):
    @property
    def watch_repos(self) -> tuple[str, ...]: ...


class WatchApp(Protocol):
    def scoped_token(self, owner: str, repos: tuple[str, ...], permissions: Obj) -> str: ...


class WatchModule(Protocol):
    def parse_config(self, text: str) -> WatchConfig: ...
    def make_app(self, cfg: WatchConfig) -> WatchApp: ...


class RateLimitError(RuntimeError):
    """Raised when GitHub API rate limit is near exhaustion."""


def obj(value: object) -> Obj:
    if not isinstance(value, dict):
        msg = "expected GitHub object"
        raise TypeError(msg)
    return cast("Obj", value)


def items(value: object) -> list[Obj]:
    if not isinstance(value, list):
        msg = "expected GitHub list"
        raise TypeError(msg)
    return [obj(item) for item in cast("list[object]", value)]


def epoch(value: object) -> float | None:
    if not isinstance(value, str):
        return None
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def placement(name: str, group: str) -> str:
    if name.lower().startswith("dell-"):
        return "Dell"
    if name.startswith("GitHub Actions") or group == "GitHub Actions":
        return "GitHub hosted"
    return "Other runner" if name else "Unassigned"


class _ResponseProto(Protocol):
    @property
    def status(self) -> int: ...
    @property
    def reason(self) -> str: ...
    @property
    def will_close(self) -> bool: ...
    @property
    def headers(self) -> http.client.HTTPMessage: ...
    def read(self) -> bytes: ...


class _ConnProto(Protocol):
    def request(self, method: str, url: str, headers: dict[str, str]) -> None: ...
    def getresponse(self) -> _ResponseProto: ...
    def close(self) -> None: ...


class _PostResponseProto(Protocol):
    @property
    def status(self) -> int: ...
    def __enter__(self) -> Self: ...
    def __exit__(self, *args: object) -> None: ...


@final
class GitHubClient:
    """Thread-safe keep-alive HTTPS client with ETag (304) and rate-limit guard."""

    def __init__(
        self,
        *,
        host: str = GITHUB_HOST,
        timeout: float = 10.0,
        rate_limit_floor: int = RATE_LIMIT_FLOOR,
        clock: Callable[[], float] = time.time,
        connection_factory: Callable[[], _ConnProto] | None = None,
    ) -> None:
        self.host = host
        self.timeout = timeout
        self.rate_limit_floor = rate_limit_floor
        self._clock = clock
        self._ssl_context = ssl.create_default_context()
        self._connection_factory = connection_factory
        self._local = threading.local()
        self._lock = threading.Lock()
        self._conns: list[_ConnProto] = []
        self.rate_limit_remaining: int | None = None
        self.rate_limit_reset: float = 0.0

    def _connection(self) -> _ConnProto:
        conn = cast("_ConnProto | None", getattr(self._local, "conn", None))
        if conn is None:
            conn = (
                self._connection_factory()
                if self._connection_factory is not None
                else cast(
                    "_ConnProto",
                    cast(
                        "object",
                        http.client.HTTPSConnection(
                            self.host, timeout=self.timeout, context=self._ssl_context
                        ),
                    ),
                )
            )
            self._local.conn = conn
            with self._lock:
                self._conns.append(conn)
        return conn

    def _reset_connection(self) -> None:
        conn = cast("_ConnProto | None", getattr(self._local, "conn", None))
        if conn is not None:
            with contextlib.suppress(OSError):
                conn.close()
            self._local.conn = None

    def close(self) -> None:
        with self._lock:
            for conn in self._conns:
                with contextlib.suppress(OSError):
                    conn.close()
            self._conns.clear()

    def _check_rate_limit(self) -> None:
        with self._lock:
            remaining = self.rate_limit_remaining
            reset = self.rate_limit_reset
        if remaining is not None and remaining <= self.rate_limit_floor and self._clock() < reset:
            msg = f"GitHub API rate limit low (remaining={remaining})"
            raise RateLimitError(msg)

    def _record_rate_limit(self, headers: http.client.HTTPMessage) -> None:
        raw_remaining = headers.get("X-RateLimit-Remaining")
        raw_reset = headers.get("X-RateLimit-Reset")
        if raw_remaining is None:
            return
        try:
            remaining = int(raw_remaining)
            reset = float(raw_reset) if raw_reset is not None else 0.0
        except ValueError:
            return
        with self._lock:
            self.rate_limit_remaining = remaining
            if reset > 0:
                self.rate_limit_reset = reset

    def _send_once(
        self, path: str, headers: dict[str, str]
    ) -> tuple[int, str, http.client.HTTPMessage, bytes]:
        last_exc: Exception | None = None
        for attempt in range(2):
            conn = self._connection()
            try:
                conn.request("GET", path, headers=headers)
                response = conn.getresponse()
                body = response.read()
                status_code = response.status
                reason = response.reason
                resp_headers = response.headers
                if response.will_close:
                    self._reset_connection()
            except (http.client.HTTPException, OSError) as exc:
                self._reset_connection()
                last_exc = exc
                if attempt == 0:
                    continue
                raise
            return status_code, reason, resp_headers, body
        if last_exc is not None:
            raise last_exc
        msg = f"GitHub GET failed: {path}"
        raise RuntimeError(msg)

    def get_json(
        self,
        path: str,
        token: str,
        *,
        etag_cache: dict[str, tuple[str, Obj]] | None = None,
    ) -> Obj:
        self._check_rate_limit()
        headers: dict[str, str] = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Authorization": f"Bearer {token}",
            "User-Agent": "forge-ci-git-ops",
            "Connection": "keep-alive",
        }
        cached = etag_cache.get(path) if etag_cache is not None else None
        if cached is not None:
            headers["If-None-Match"] = cached[0]

        status_code, reason, resp_headers, body = self._send_once(path, headers)
        self._record_rate_limit(resp_headers)
        if status_code == HTTP_NOT_MODIFIED and cached is not None:
            return cached[1]
        if status_code >= HTTP_BAD_REQUEST:
            if status_code in {403, 429} and self.rate_limit_remaining == 0:
                msg = "GitHub API rate limit exhausted"
                raise RateLimitError(msg)
            raise urllib.error.HTTPError(GITHUB_API + path, status_code, reason, resp_headers, None)
        parsed = obj(cast("object", json.loads(body)))
        etag = resp_headers.get("ETag")
        if etag_cache is not None and etag:
            etag_cache[path] = (etag, parsed)
        return parsed


def read_json(path: str, token: str) -> Obj:
    request = urllib.request.Request(  # noqa: S310 -- fixed GitHub HTTPS origin
        GITHUB_API + path,
        headers={
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Authorization": f"Bearer {token}",
            "User-Agent": "forge-ci-git-ops",
        },
    )
    with cast("HTTPResponse", urllib.request.urlopen(request, timeout=10)) as response:  # noqa: S310
        return obj(cast("object", json.loads(response.read())))


class PullRequest(TypedDict):
    number: int


class RunSource(TypedDict, total=False):
    event: str
    head_branch: str
    pull_requests: list[PullRequest]


class JobReference(TypedDict):
    event: str | None
    pr_number: int | None


def _run_reference(raw: object) -> JobReference:
    run = cast("RunSource", raw)
    event = run.get("event")
    pulls = run.get("pull_requests") or []
    number = pulls[0].get("number") if len(pulls) == 1 else None
    if event == "merge_group" and not pulls:
        # GitHub leaves pull_requests empty on queue runs. Only trust a
        # canonical queue ref for the merge_group event, never a push.
        match = re.fullmatch(
            r"gh-readonly-queue/.+/pr-([1-9][0-9]{0,15})-[0-9a-f]{40}",
            str(run.get("head_branch") or ""),
        )
        if match:
            number = int(match[1])
    return {"event": event, "pr_number": number}


def job_record(run: Obj, job: Obj) -> Obj:
    reference = _run_reference(run)
    name = str(job.get("runner_name") or "")
    actor = obj(run.get("triggering_actor") or run.get("actor") or {})
    return {
        "id": job["id"],
        "run_id": run["id"],
        "attempt": run["run_attempt"],
        "workflow": run["name"],
        "workflow_id": run.get("workflow_id"),
        "title": run["display_title"],
        "branch": run["head_branch"],
        "name": job["name"],
        "status": job["status"],
        "conclusion": job.get("conclusion"),
        "runner": name or None,
        "runner_name": name or None,
        "runner_group_name": job.get("runner_group_name"),
        "labels": job.get("labels") or [],
        "html_url": job.get("html_url"),
        "head_sha": job.get("head_sha") or run.get("head_sha"),
        "actor": actor.get("login"),
        "pr_number": reference["pr_number"],
        "event": reference["event"],
        "placement": placement(name, str(job.get("runner_group_name") or "")),
        "created_at": epoch(job.get("created_at")) or epoch(run["created_at"]),
        "started_at": epoch(job.get("started_at")),
        "completed_at": epoch(job.get("completed_at")),
        "steps": [
            [step["name"], step["status"], step.get("conclusion")]
            for step in items(job.get("steps") or [])[:200]
        ],
        "step_timings": [
            {
                "name": step["name"],
                "status": step["status"],
                "conclusion": step.get("conclusion"),
                "started_at": epoch(step.get("started_at")),
                "completed_at": epoch(step.get("completed_at")),
            }
            for step in items(job.get("steps") or [])[:200]
        ],
    }


def _since_iso(now: float) -> str:
    bucketed = (
        int((now - RUN_QUERY.window_s) // RUN_QUERY.since_bucket_s) * RUN_QUERY.since_bucket_s
    )
    return datetime.fromtimestamp(bucketed, UTC).isoformat().replace("+00:00", "Z")


def collect_repo(  # noqa: PLR0913 -- optional keyword knobs keep backward compatibility
    repo: str,
    now: float,
    get: Callable[[str], Obj],
    cache: dict[str, list[Obj]],
    *,
    refresh_completed: bool = True,
    clock: Callable[[], float] | None = None,
) -> tuple[Obj, dict[str, list[Obj]]]:
    base = f"/repos/{repo}/actions/runs"
    runs: dict[object, Obj] = {}
    partial = False
    since = _since_iso(now)
    states: tuple[str, ...] = (*RUN_STATES, FINISHED) if refresh_completed else RUN_STATES
    for state in states:
        limit = RUN_QUERY.history_limit if state == FINISHED else RUN_QUERY.run_limit
        params: dict[str, str | int] = {"status": state, "per_page": limit}
        if state == FINISHED:
            params["created"] = f">={since}"
        page = get(f"{base}?{urllib.parse.urlencode(params)}")
        batch = items(page["workflow_runs"])
        partial |= int(str(page["total_count"])) > len(batch)
        runs.update((run["id"], run) for run in batch)
    jobs: dict[object, Obj] = {}
    saved: dict[str, list[Obj]] = {}
    if not refresh_completed:
        cutoff = now - RUN_QUERY.window_s
        for key, records in cache.items():
            recent = [
                rec
                for rec in records
                if isinstance(rec.get("completed_at"), (int, float))
                and float(cast("int | float", rec["completed_at"])) >= cutoff
            ]
            if recent:
                saved[key] = recent
                jobs.update((job["id"], job) for job in recent)
    for run in runs.values():
        key = f"{run['id']}:{run['run_attempt']}"
        finished = run["status"] == FINISHED
        records = cache.get(key) if finished else None
        if records is None:
            path = f"{base}/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
            batch = get(path)
            rows = items(batch["jobs"])
            if int(str(batch["total_count"])) > len(rows):
                rows.extend(items(get(f"{path}&page=2")["jobs"]))
            partial |= int(str(batch["total_count"])) > len(rows)
            records = [job_record(run, job) for job in rows]
        else:
            # Backfill old collectors' caches without fetching job details again.
            # Keep known PRs when GitHub stops reporting them after close.
            reference = _run_reference(run)
            records = (
                [job | reference for job in records]
                if reference["pr_number"] is not None
                else records
            )
        if finished:
            saved[key] = records
        jobs.update((job["id"], job) for job in records)
    observed_at = clock() if clock is not None else now
    return {
        "name": repo,
        "observed_at": observed_at,
        "partial": partial,
        "jobs": list(jobs.values()),
    }, saved


def _load_repo_state(
    path: Path,
) -> tuple[dict[str, list[Obj]], dict[str, tuple[str, Obj]], float]:
    if not path.is_file():
        return {}, {}, 0.0
    raw = obj(cast("object", json.loads(path.read_text(encoding="utf-8"))))
    runs_field = raw.get("completed_runs")
    if isinstance(runs_field, dict):
        runs_raw = obj(cast("object", runs_field))
        cache = {key: items(value) for key, value in runs_raw.items()}
        etags: dict[str, tuple[str, Obj]] = {}
        raw_etags = raw.get("etags")
        if isinstance(raw_etags, dict):
            for req_path, entry in cast("Obj", raw_etags).items():
                if isinstance(entry, dict):
                    e = cast("Obj", entry)
                    etag = e.get("etag")
                    body = e.get("body")
                    if isinstance(etag, str) and isinstance(body, dict):
                        etags[req_path] = (etag, cast("Obj", body))
        raw_ts = raw.get("completed_refreshed_at")
        completed_ts = float(raw_ts) if isinstance(raw_ts, (int, float)) else 0.0
        return cache, etags, completed_ts
    # Legacy cache format: flat dict of run_key -> list[job].
    return {key: items(value) for key, value in raw.items()}, {}, 0.0


def _save_repo_state(
    path: Path,
    saved: dict[str, list[Obj]],
    etags: dict[str, tuple[str, Obj]],
    completed_refreshed_at: float,
) -> None:
    payload = {
        "completed_runs": saved,
        "etags": {
            req_path: {"etag": etag, "body": body} for req_path, (etag, body) in etags.items()
        },
        "completed_refreshed_at": completed_refreshed_at,
    }
    staged = path.with_suffix(".tmp")
    _ = staged.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    staged.replace(path)


def collect_one(  # noqa: PLR0913 -- optional keyword overrides for testing/pooling
    repo: str,
    token: str,
    now: float,
    directory: Path,
    previous: Obj | None,
    *,
    client: GitHubClient | None = None,
    clock: Callable[[], float] = time.time,
) -> Obj:
    path = directory / f"{repo.replace('/', '__')}.json"
    try:
        cache, etags, completed_ts = _load_repo_state(path)
        refresh_completed = (
            completed_ts <= 0.0 or (now - completed_ts) >= COMPLETED_REFRESH_S or not cache
        )
        used_paths: set[str] = set()

        def fetch(url_path: str) -> Obj:
            used_paths.add(url_path)
            if client is not None:
                return client.get_json(url_path, token, etag_cache=etags)
            return read_json(url_path, token)

        snapshot, saved = collect_repo(
            repo,
            now,
            fetch,
            cache,
            refresh_completed=refresh_completed,
            clock=clock,
        )
        # Keep only ETags used recently (plus completed list ETag while warm).
        pruned_etags = {
            k: v for k, v in etags.items() if k in used_paths or "status=completed" in k
        }
        new_completed_ts = clock() if refresh_completed else completed_ts
        _save_repo_state(path, saved, pruned_etags, new_completed_ts)
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        http.client.HTTPException,
        RateLimitError,
    ) as exc:
        print(f"{repo}: Actions collection failed ({type(exc).__name__})", file=sys.stderr)
        return {**(previous or {"name": repo, "observed_at": None, "jobs": []}), "partial": True}
    return snapshot


def _default_urlopen(req: urllib.request.Request, timeout: float) -> _PostResponseProto:
    return cast("_PostResponseProto", cast("object", urllib.request.urlopen(req, timeout=timeout)))  # noqa: S310 -- caller passes configured HTTPS/loopback URL


def post_json_with_retry(  # noqa: PLR0913 -- explicit retry/test hooks
    url: str,
    payload: bytes,
    token: str,
    *,
    retry_delays: Sequence[float] = DEFAULT_RETRY_DELAYS,
    timeout: float = 20.0,
    opener: Callable[[urllib.request.Request, float], _PostResponseProto] | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    """POST JSON with bounded exponential backoff on 5xx/429/network errors."""
    open_fn = opener or _default_urlopen
    total_attempts = len(retry_delays) + 1
    for attempt in range(total_attempts):
        request = urllib.request.Request(  # noqa: S310 -- configured HTTPS/loopback endpoint
            url,
            data=payload,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with open_fn(request, timeout) as response:
                return int(response.status)
        except urllib.error.HTTPError as exc:
            if exc.code not in RETRYABLE_STATUS_CODES or attempt >= len(retry_delays):
                raise
            delay = retry_delays[attempt]
            reason = f"HTTP {exc.code}"
            msg = f"POST {url} ({reason}): retry {attempt + 1}/{total_attempts} in {delay:.1f}s"
            print(msg, file=sys.stderr)
            sleep(delay)
        except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
            if attempt >= len(retry_delays):
                raise
            delay = retry_delays[attempt]
            reason = type(exc).__name__
            msg = f"POST {url} ({reason}): retry {attempt + 1}/{total_attempts} in {delay:.1f}s"
            print(msg, file=sys.stderr)
            sleep(delay)
    msg = f"POST {url} exhausted retries"
    raise RuntimeError(msg)


def _optional_signal_push(
    payload: bytes,
    signal_url: str,
    signal_token: str,
) -> None:
    if not signal_url or not signal_token:
        return
    target = f"{signal_url.rstrip('/')}/v1/git-ops/snapshot"
    try:
        status_code = post_json_with_retry(target, payload, signal_token, timeout=10.0)
        print(f"Signal Git Ops snapshot push: HTTP {status_code}")
    except Exception as exc:  # noqa: BLE001 -- best-effort mirror; primary ingest still runs
        print(f"Signal Git Ops snapshot push failed ({type(exc).__name__})", file=sys.stderr)


def _resolve_tokens(app: WatchApp, watch_repos: tuple[str, ...]) -> dict[str, str]:
    owners = {repo.split("/")[0] for repo in watch_repos}
    tokens: dict[str, str] = {}
    for owner in sorted(owners):
        repositories = tuple(
            repo.split("/")[1] for repo in watch_repos if repo.startswith(f"{owner}/")
        )
        try:
            token = app.scoped_token(owner, repositories, {"actions": "read"})
        except Exception:  # noqa: BLE001 -- app installations can cover selected repositories
            for name in repositories:
                try:
                    tokens[f"{owner}/{name}"] = app.scoped_token(
                        owner, (name,), {"actions": "read"}
                    )
                except Exception:  # noqa: BLE001 -- do not fail other repositories
                    print(f"{owner}/{name}: no Actions read access", file=sys.stderr)
        else:
            tokens.update((f"{owner}/{name}", token) for name in repositories)
    return tokens


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    _ = parser.add_argument("--watch-dir", type=Path, default=Path("/usr/local/lib/forge-quick"))
    _ = parser.add_argument(
        "--watch-config", type=Path, default=Path("/etc/forge-pool-watch/config.toml")
    )
    _ = parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/forge-git-ops"))
    _ = parser.add_argument(
        "--ingest-url", default=_env.get(EnvKey.FORGE_GIT_OPS_INGEST_URL, INGEST_URL)
    )
    _ = parser.add_argument("--signal-url", default=_env.get(EnvKey.FORGE_SIGNAL_GIT_OPS_URL, ""))
    signal_token_file_env = _env.get(EnvKey.FORGE_SIGNAL_GIT_OPS_TOKEN_FILE)
    _ = parser.add_argument(
        "--signal-token-file",
        type=Path,
        default=Path(signal_token_file_env) if signal_token_file_env else None,
    )
    _ = parser.add_argument("--snapshot-only", action="store_true")
    return parser.parse_args()


def main() -> None:
    args = _parse_args()
    watch_dir = cast("Path", args.watch_dir)
    watch_config = cast("Path", args.watch_config)
    state = cast("Path", args.state_dir)
    sys.path.insert(0, str(watch_dir))
    watch = cast("WatchModule", cast("object", importlib.import_module("pool_watch")))
    config = watch.parse_config(watch_config.read_text())
    app = watch.make_app(config)
    sweep_start = time.time()
    latest = state / "snapshot.json"
    previous = {
        row["name"]: row
        for row in (
            items(obj(cast("object", json.loads(latest.read_text())))["repositories"])
            if latest.is_file()
            else []
        )
    }
    tokens = _resolve_tokens(app, config.watch_repos)

    gh_client = GitHubClient()

    def collect(repo: str) -> Obj:
        token = tokens.get(repo)
        if token is None:
            return {
                **previous.get(repo, {"name": repo, "observed_at": None, "jobs": []}),
                "partial": True,
            }
        return collect_one(repo, token, sweep_start, state, previous.get(repo), client=gh_client)

    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = list(pool.map(collect, config.watch_repos))
    finally:
        gh_client.close()

    # Stamp snapshot observed_at AFTER collection finishes, not before.
    observed_at = time.time()
    data = json.dumps({"observed_at": observed_at, "repositories": rows}, separators=(",", ":"))
    staged = latest.with_suffix(".tmp")
    _ = staged.write_text(data, encoding="utf-8")
    staged.replace(latest)
    if cast("bool", args.snapshot_only):
        return

    payload = data.encode("utf-8")
    signal_url = cast("str", args.signal_url).strip()
    signal_token_file = cast("Path | None", args.signal_token_file)
    signal_token = _env.get(EnvKey.FORGE_SIGNAL_GIT_OPS_TOKEN, "").strip()
    if not signal_token and signal_token_file is not None and signal_token_file.is_file():
        signal_token = signal_token_file.read_text(encoding="utf-8").strip()
    _optional_signal_push(payload, signal_url, signal_token)

    token = Path("/var/lib/forge-metrics/token").read_text(encoding="utf-8").strip()
    ingest_url = cast("str", args.ingest_url).strip()
    status_code = post_json_with_retry(ingest_url, payload, token, timeout=20.0)
    print(f"Git Ops snapshot: {len(rows)} repositories (HTTP {status_code})")


if __name__ == "__main__":
    main()
