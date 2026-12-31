from __future__ import annotations

import asyncio
import base64
import hashlib
import json
from contextlib import aclosing
from typing import TYPE_CHECKING, cast, final

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from pathlib import Path

    from google.protobuf.message import Message
    from starlette.responses import StreamingResponse

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from google.protobuf.json_format import MessageToDict
from pydantic import TypeAdapter

import forge_metrics_agent as agent_mod
from forge_dash.app import (
    INGEST_LIMITS,
    STREAM_VERSION_HEADER,
    Dashboard,
    create_app,
)
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.generated import telemetry_pb2 as pb
from forge_dash.models import HostStatus

_HOSTS = TypeAdapter(list[HostStatus])
TOKEN = "e640-test-token"  # noqa: S105 - test fixture
DROPLET_TOKEN = "droplet-test-token"  # noqa: S105


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def sample(**overrides: float) -> dict[str, float]:
    base: dict[str, float] = {
        "cpu_pct": 42.5,
        "cpu_count": 64,
        "load1": 12.0,
        "load5": 10.0,
        "load15": 8.0,
        "mem_total_bytes": 128 * 2**30,
        "mem_used_bytes": 70 * 2**30,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 1000.0,
        "net_tx_bps": 2000.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 4096.0,
        "uptime_s": 3600.0,
    }
    base.update(overrides)
    return base


@final
class Clock:
    def __init__(self) -> None:
        self.now = 1_000_000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def client(clock: Clock) -> TestClient:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": _hash(TOKEN), "admin-droplet": _hash(DROPLET_TOKEN)},
    )
    app, _ = create_app(settings, clock=clock)
    return TestClient(app)


@pytest.fixture(autouse=True)
def legacy_admin(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_in(_browser: BrowserLogin, _request: object) -> bool:
        return True

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)


def post(client: TestClient, token: str | None, body: object) -> int:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    return client.post("/api/ingest", content=json.dumps(body), headers=headers).status_code


def host_map(client: TestClient) -> dict[str, HostStatus]:
    return {h.host.id: h for h in _HOSTS.validate_json(client.get("/api/hosts").content)}


# --- /api/v2/stream: base64 Protobuf StreamFrame events (#232) -------------------------------

STREAM_HOST = "dell-fsx3mn2"
_DIAGNOSTIC_GROUPS = (
    ("cpu", ""),
    ("psi", "psi_"),
    ("power", ""),
    ("jobs", "jobs_"),
    ("disk", "disk_"),
)
_COLD_JSON_BLOCKS = ("btrfs_layers", "disk_janitor", "deploy_mode")
_STREAM_DIAGNOSTICS: dict[str, object] = {
    "cpu_on_pct": 42.57,
    "cpu_user_pct": 35.0,
    "cpu_system_pct": 5.0,
    "cpu_iowait_pct": 2.5,
    "cpu_steal_pct": 0.0,
    "cpu_idle_pct": 57.43,
    "cpu_throttled_pct": 0.01,
    "cgroup_throttled_periods_pct": 0.0,
    "cgroup_throttled_units": 3,
    "procs_running": 8,
    "procs_blocked": 1,
    "cpu_ci_jobs_pct": 34.0,
    "cpu_attestation_pct": 1.0,
    "cpu_system_other_pct": 7.5,
    "cpu_max_core_pct": 95.0,
    "cpu_busy_cores": 28,
    "cpu_temp_max_c": 74.1,
    "cpu_power_w": 190.3,
    "cpu_power_cap_w": 190.0,
    "chassis_power_w": 310.0,
    "cpu_freq_avg_mhz": 2400.5,
    "jobs_ci_running": 6,
    "jobs_attestation_running": 1,
    "jobs_total_running": 7,
    "psi_cpu_some_pct": 1.2,
    "psi_cpu_full_pct": 0.1,
    "psi_io_some_pct": 3.4,
    "psi_io_full_pct": 2.1,
    "psi_memory_some_pct": 0.0,
    "psi_memory_full_pct": 0.0,
    "disk_flush_iops": 12.0,
    "disk_flush_await_ms": 1.5,
    "disk_discard_iops": 0.0,
    "disk_discard_await_ms": 0.0,
    "disk_max_queue_depth": 4.125,
    "vm": {
        "dirty_bytes": 123_456_789_012,
        "writeback_bytes": 10_000_000,
        "dirty_limit_bytes": 12_000_000_000,
        "dirty_limit_pct": 1.25,
        "dirty_mode": "bytes",
        "dirty_ratio": 10,
        "pswpout_ps": 1.5,
        "pgscan_direct_ps": 12.5,
    },
    "io_stalls": {
        "source": "stack",
        "samples": 10,
        "d_threads_avg": 1.2,
        "d_threads_max": 3,
        "categories": {"fsync": 0.5, "syncfs": 0.1, "btrfs_tx_commit": 0.4, "other": 0.2},
        "top_offenders": [
            {
                "comm": "btrfs-transacti",
                "category": "btrfs_tx_commit",
                "d_threads_avg": 0.4,
                "o_sync_fds": 2,
                "write_bps": 1234.5,
            },
            {"comm": "rustc", "category": "fsync", "d_threads_avg": 0.3},
        ],
    },
    "stack_stalls": {
        "source": "ebpf",
        "categories": {"fsync": 10, "direct_io": 2, "writeback": 5, "journal": 1, "other": 3},
        "cgroups": [
            {
                "id": "18446744073709551615",
                "name": "dyn-fastled-1.scope",
                "categories": {"fsync": 4, "writeback": 1},
            }
        ],
    },
    "devices": {
        "nvme0n1": {
            "busy_pct": 15.25,
            "queue_depth": 2.125,
            "await_ms": 1.2,
            "read_bps": 123_456_789.1,
            "write_bps": 20e6,
            "read_iops": 500.0,
            "write_iops": 800.0,
            "in_flight": 2,
            "is_virtual": False,
        },
        "sda": {"busy_pct": 1.0, "queue_depth": 0.0, "read_bps": 0.0, "write_bps": 4096.0},
    },
    "net_resources": [
        {
            "resource": "crates.io/pkg-1",
            "rx_bps": 1_234_567.8,
            "cached_bps": 5e5,
            "requests": 10,
            "source": "url-cache",
        },
        {"resource": "ghcr.io", "rx_bps": 12.5},
    ],
}


def _stream_sample(clock: Clock, *, cpu_cap_w: float = 190.0, **core: float) -> dict[str, object]:
    """A sample as a busy Dell posts it: diagnostics plus cold blocks."""
    return {
        **sample(**core),
        "gh_runner_slots": 8,
        "gh_runner_slots_updated_at": clock.now - 1,
        "gh_jobs_running": 6,
        "gh_jobs_updated_at": clock.now - 1,
        "diagnostics": _STREAM_DIAGNOSTICS,
        "power": {
            "observed_at": 999_990.0,
            "profile": "balanced",
            "cpu_power_w": 181.5,
            "cpu_cap_w": cpu_cap_w,
            "circuit_name": "rack-a.1",
            "socket_watts": [90.5, 91.0],
            "governor": "schedutil",
            "boost_enabled": True,
            "cap_utilization_pct": 95.5,
        },
        "gh_lanes": [
            {"name": "ci", "max": 6, "busy": 5, "seed_mode": "warm", "seed_compile_s": 42},
            {"name": "attest", "max": 2, "busy": 1},
        ],
        "btrfs_layers": {
            "observed_at": 999_990.0,
            "filesystem": {
                "path": "/var/lib/forge-build",
                "total_bytes": 1_000_000_000_000,
                "used_bytes": 350_000_000_000,
                "free_bytes": 650_000_000_000,
            },
            "layers": {
                "delta_uppers": {
                    "source": "btrfs",
                    "total_bytes": 12_000_000_000,
                    "exclusive_bytes": 9_000_000_000,
                    "shared_bytes": 3_000_000_000,
                }
            },
            "summary": {
                "total_bytes": 12_000_000_000,
                "exclusive_bytes": 9_000_000_000,
                "shared_bytes": 3_000_000_000,
                "free_bytes": 650_000_000_000,
                "cache_budget_bytes": 800_000_000_000,
                "over_budget": False,
            },
        },
        "disk_janitor": {
            "observed_at": 999_990.0,
            "overall_state": "warn",
            "dry_run": False,
            "mounts": [
                {
                    "path": "/",
                    "tier": "ssd",
                    "fs_type": "btrfs",
                    "present": True,
                    "state": "warn",
                    "used_pct": 76.5,
                }
            ],
            "gates_squota": {
                "path": "/var/lib/soldr-dist/state/gates",
                "present": True,
                "state": "ok",
                "source": "squota",
                "used_gib": 30.0,
                "limit_gib": 96.0,
                "used_pct": 31.3,
                "budget_pct": 60.0,
            },
            "last_reclaim_bytes": {"docker_builder": 2_048},
            "total_reclaimed_bytes": 2_048,
            "actions_count": 2,
            "skipped_locked": 1,
            "warnings": ["mount / (ssd) at 76.5% [warn]"],
            "errors": [],
        },
        "deploy_mode": {
            "phase": "draining",
            "updated_at": 999_990.0,
            "deploy_id": "dm-20261202-01",
            "ref": "abcdef1234567",
            "redeploy_mode": "auto",
            "cold_reset_components": [],
            "needs_reboot": False,
            "held_external_drain": False,
            "clear_probes": 1,
            "switch_attempts": 0,
            "rollback_attempts": 0,
            "reason": "waiting for 1 active job",
            "started_at": 999_900.0,
        },
    }


def _stream_dash(clock: Clock) -> tuple[TestClient, Dashboard]:
    settings = Settings(legacy_ingest=True, token_hashes={STREAM_HOST: _hash(TOKEN)})
    app, dash = create_app(settings, clock=clock)
    return TestClient(app), dash


def _read_chunks(dash: Dashboard, path: str, last_id: str | None, count: int) -> list[str]:
    """The first ``count`` chunks after ``retry:`` of a stream resumed from ``last_id``."""

    async def read() -> list[str]:
        headers = [] if last_id is None else [(b"last-event-id", last_id.encode())]
        request = Request({"type": "http", "headers": headers})
        response: StreamingResponse = await (
            dash.stream_v2(request) if path == "/api/v2/stream" else dash.stream(request)
        )
        if path == "/api/v2/stream":
            assert response.headers[STREAM_VERSION_HEADER] == dash.store.cursor()
            assert response.headers["cache-control"] == "private, no-store"
        iterator = cast("AsyncGenerator[str, None]", response.body_iterator)
        async with aclosing(iterator):
            assert (await anext(iterator)).startswith("retry:")
            return [await anext(iterator) for _ in range(count)]

    return asyncio.run(read())


def _frames(chunk: str) -> list[tuple[str | None, pb.StreamFrame]]:
    """The ``(id, StreamFrame)`` of every server-sent event in a v2 chunk."""
    out: list[tuple[str | None, pb.StreamFrame]] = []
    for event in chunk.removesuffix("\n\n").split("\n\n"):
        fields = dict(line.split(": ", 1) for line in event.splitlines())
        assert fields["event"] == "frame"
        frame = pb.StreamFrame.FromString(base64.b64decode(fields["data"], validate=True))
        out.append((fields.get("id"), frame))
    return out


def _legacy_event(chunk: str) -> dict[str, object]:
    return cast("dict[str, object]", json.loads(chunk.splitlines()[2].removeprefix("data: ")))


def _obj(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _items(value: object) -> list[object]:
    assert isinstance(value, list)
    return cast("list[object]", value)


def _as_dict(message: Message) -> dict[str, object]:
    return cast(
        "dict[str, object]",
        MessageToDict(
            message,
            preserving_proto_field_name=True,
            always_print_fields_with_no_presence=True,
        ),
    )


def _assert_same(decoded: object, legacy: object, path: str = "") -> None:
    """A decoded Protobuf value against the legacy JSON value it has to equal.

    Integers, timestamps and strings are exact; a float field is within float32 precision.
    """
    if isinstance(legacy, dict):
        ours, theirs = _obj(decoded), _obj(cast("object", legacy))
        assert sorted(ours) == sorted(theirs), path
        for key, value in theirs.items():
            _assert_same(ours[key], value, f"{path}.{key}")
    elif isinstance(legacy, list):
        ours_list, theirs_list = _items(decoded), _items(cast("object", legacy))
        assert len(ours_list) == len(theirs_list), path
        for index, value in enumerate(theirs_list):
            _assert_same(ours_list[index], value, f"{path}[{index}]")
    elif isinstance(legacy, bool):
        assert decoded is legacy, path
    elif isinstance(legacy, int):
        # Protobuf JSON writes a 64-bit integer as a decimal string.
        assert isinstance(decoded, (int, str)), path
        assert int(decoded) == legacy, path
    elif isinstance(legacy, float):
        assert isinstance(decoded, (int, float)), path
        assert decoded == pytest.approx(legacy, rel=1e-6, abs=1e-9), path
    else:
        assert isinstance(legacy, str)
        assert isinstance(decoded, str), path
        # An enum is PREFIX_<LITERAL>.
        enum_name = "_" + legacy.upper().replace("-", "_")
        assert decoded == legacy or decoded.endswith(enum_name), path


def _legacy_shape(point: pb.SamplePoint) -> dict[str, object]:
    """A decoded SamplePoint laid out as the hot fields of the legacy sample JSON."""
    out = _as_dict(point)
    diagnostics = _obj(out["diagnostics"])
    flat: dict[str, object] = {}
    for group, prefix in _DIAGNOSTIC_GROUPS:
        for name, value in _obj(diagnostics.pop(group)).items():
            flat[prefix + name] = value
    devices = [_obj(disk) for disk in _items(diagnostics.pop("disks"))]
    flat["devices"] = {str(disk.pop("device")): disk for disk in devices}
    flat["net_resources"] = _obj(diagnostics.pop("net_resources"))["resources"]
    for cgroup in _items(_obj(diagnostics["stack_stalls"])["cgroups"]):
        _obj(cgroup)["id"] = _obj(cgroup).pop("cgroup_id")
    out["diagnostics"] = {**diagnostics, **flat}
    return out


@pytest.mark.parametrize("path", ["/api/stream", "/api/v2/stream"])
def test_v2_stream_requires_the_admin_login_of_the_legacy_stream(
    monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    def signed_out(_browser: BrowserLogin, _request: Request) -> bool:
        return False

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_out)
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", "1")
    monkeypatch.setenv("FORGE_ADMIN_KEY", "fixture-key")
    app, _ = create_app()
    with TestClient(app) as client:
        for headers in (
            {},
            {"Authorization": "Bearer wrong"},
            {"Authorization": "Basic fixture-key"},
        ):
            denied = client.get(path, params={"key": "fixture-key"}, headers=headers)
            assert denied.status_code == 401
            assert denied.headers["cache-control"] == "private, no-store"

        accepted = {"Authorization": "Bearer fixture-key"}
        with client.stream("GET", path, headers=accepted) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            assert response.headers["cache-control"] == "private, no-store"
            assert next(response.iter_lines()) == "retry: 3000"


def test_v2_stream_frames_decode_to_the_values_of_the_legacy_stream(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        assert post(client, TOKEN, _stream_sample(clock, cpu_pct=37.25)) == 204
        sample_id = dash.store.cursor()
        dash.store.publish("gitops", '{"type":"gitops"}')

        legacy = _legacy_event(_read_chunks(dash, "/api/stream", start, 2)[1])
        posted = _obj(legacy["sample"])
        # The resumed stream opens with the host's cold state, then replays what was missed.
        cold_chunk, sample_chunk, gitops_chunk = _read_chunks(dash, "/api/v2/stream", start, 3)

        ((event_id, frame),) = _frames(sample_chunk)
        assert event_id == sample_id
        assert frame.seq == legacy["seq"]
        assert frame.WhichOneof("payload") == "sample"
        assert frame.sample.host_id == legacy["host"] == STREAM_HOST
        point = frame.sample.sample
        assert point.ts_ms == round(clock.now * 1000)
        assert point.cpu_pct == 37.25
        assert point.mem_used_bytes == 70 * 2**30
        decoded = _legacy_shape(point)
        assert int(cast("str", decoded.pop("ts_ms"))) == round(cast("float", posted["ts"]) * 1000)
        cold_names = {"power", "gh_lanes", *_COLD_JSON_BLOCKS}
        hot = {k: v for k, v in posted.items() if k != "ts" and k not in cold_names}
        _assert_same(decoded, hot)

        ((cold_id, cold_frame),) = _frames(cold_chunk)
        assert cold_id is None
        cold = cold_frame.cold_state
        assert cold.host_id == STREAM_HOST
        _assert_same(_as_dict(cold.power), posted["power"])
        lanes = [_obj(lane) for lane in _items(_as_dict(cold.gh_lanes)["lanes"])]
        for lane in lanes:
            lane["max"] = lane.pop("max_slots")
        _assert_same(lanes, posted["gh_lanes"])
        assert sorted(cold.json_blocks) == sorted(_COLD_JSON_BLOCKS)
        for name in _COLD_JSON_BLOCKS:
            assert json.loads(cold.json_blocks[name]) == posted[name]

        ((gitops_id, gitops),) = _frames(gitops_chunk)
        assert gitops_id == dash.store.cursor()
        assert gitops.WhichOneof("payload") == "git_ops"
        assert gitops.seq == gitops.git_ops.revision == dash.store.sequence
    assert dash.store.subscriber_count == 0


def test_v2_stream_sends_a_cold_block_once_and_again_when_it_changes(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        for cpu_cap_w in (190.0, 190.0, 150.0):
            clock.now += 5
            assert post(client, TOKEN, _stream_sample(clock, cpu_cap_w=cpu_cap_w)) == 204

        # A new connection gets the whole cold state and the latest sample, once.
        cold_chunk, latest_chunk = _read_chunks(dash, "/api/v2/stream", None, 2)
        ((cold_id, cold_frame),) = _frames(cold_chunk)
        assert cold_id == dash.store.cursor()
        assert cold_frame.cold_state.power.cpu_cap_w == 150.0
        assert len(cold_frame.cold_state.gh_lanes.lanes) == 2
        assert sorted(cold_frame.cold_state.json_blocks) == sorted(_COLD_JSON_BLOCKS)
        ((_, latest),) = _frames(latest_chunk)
        assert latest.sample.sample.ts_ms == round(clock.now * 1000)

        chunks = _read_chunks(dash, "/api/v2/stream", start, 4)
        first, second, third = (_frames(chunk) for chunk in chunks[1:])
        # The connection holds the newest power block, so the replayed older one is a change.
        assert [frame.WhichOneof("payload") for _, frame in first] == ["sample", "cold_state"]
        assert first[1][1].cold_state.power.cpu_cap_w == 190.0
        # Unchanged on the next tick: only the hot sample travels.
        assert [frame.WhichOneof("payload") for _, frame in second] == ["sample"]
        # Changed: the one block that differs follows its sample, under the same cursor.
        assert [frame.WhichOneof("payload") for _, frame in third] == ["sample", "cold_state"]
        changed = third[1][1].cold_state
        assert third[0][0] == third[1][0] == dash.store.cursor()
        assert changed.host_id == STREAM_HOST
        assert changed.power.cpu_cap_w == 150.0
        assert not changed.HasField("gh_lanes")
        assert not changed.json_blocks


def test_v2_stream_steady_state_tick_is_a_fifth_of_the_legacy_event(clock: Clock) -> None:
    client, dash = _stream_dash(clock)
    with client:
        start = dash.store.cursor()
        for _ in range(2):
            clock.now += 5
            assert post(client, TOKEN, _stream_sample(clock)) == 204

        legacy_tick = _read_chunks(dash, "/api/stream", start, 3)[2]
        v2_tick = _read_chunks(dash, "/api/v2/stream", start, 3)[2]
        assert [frame.WhichOneof("payload") for _, frame in _frames(v2_tick)] == ["sample"]
        assert legacy_tick.startswith(f"id: {dash.store.cursor()}\nevent: sample\n")
        # At least 80% smaller, counting the whole server-sent event of the same sample.
        assert len(v2_tick.encode()) <= 0.2 * len(legacy_tick.encode()), (
            len(v2_tick.encode()),
            len(legacy_tick.encode()),
        )


def test_v2_stream_announces_the_build_and_the_git_ops_revision(tmp_path: Path) -> None:
    (tmp_path / "index.html").write_bytes(b"<!doctype html>")
    (tmp_path / "assets").mkdir()
    settings = Settings(legacy_ingest=True, token_hashes={}, static_dir=tmp_path)
    _, dash = create_app(settings=settings)
    dash.store.publish("gitops", '{"type":"gitops"}')
    dash.store.publish("unknown", "{}")

    ping_chunk, build_chunk = _read_chunks(dash, "/api/v2/stream", None, 2)
    ((ping_id, ping),) = _frames(ping_chunk)
    assert ping_id == dash.store.cursor()
    assert (ping.seq, ping.git_ops.revision) == (2, 1)
    ((build_id, build),) = _frames(build_chunk)
    assert build_id is None
    assert build.build_id == dash.build_id


# ---- Protobuf ingest and hash-gated cold telemetry (forge-ci.com#231) ----

_V2_INGEST = "/api/v2/ingest"
_PROTOBUF = "application/x-protobuf"
_FLEET_BLOCK: dict[str, object] = {
    "drain": {"owner": "operator", "reason": "maintenance", "expires_at": 1_000_600},
    "deploy": {"step": "draining", "ref": "309abc"},
}
_DEPLOY_STATUS_BLOCK: dict[str, object] = {
    "observed_at": 999_990,
    "active_jobs": 2,
    "drain": {"present": True, "owner": "operator"},
}


def post_v2(
    client: TestClient,
    token: str | None,
    values: dict[str, object] | bytes,
    *,
    host: str | None = None,
    content_type: str = _PROTOBUF,
) -> int:
    body = values if isinstance(values, bytes) else agent_mod.encode_ingest_envelope(values)
    headers = {"Content-Type": content_type}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if host:
        headers["X-Forge-Host"] = host
    return client.post(_V2_INGEST, content=body, headers=headers).status_code


def _full_sample(clock: Clock, **core: float) -> dict[str, object]:
    return {
        **_stream_sample(clock, **core),
        "fleet": _FLEET_BLOCK,
        "deploy_status": _DEPLOY_STATUS_BLOCK,
    }


def test_v2_ingest_enforces_the_token_and_host_claim_of_the_legacy_ingest(
    client: TestClient, clock: Clock
) -> None:
    values: dict[str, object] = dict(sample())
    assert post_v2(client, None, values) == 401
    assert post_v2(client, "wrong", values) == 401
    # A token copied onto the wrong machine must never post as its owner.
    assert post_v2(client, DROPLET_TOKEN, values, host="dell-jw22zc3") == 403
    assert post_v2(client, TOKEN, values, host="admin-droplet") == 403
    assert host_map(client)["dell-jw22zc3"].latest is None

    assert post_v2(client, TOKEN, values, host="dell-jw22zc3") == 204
    # One rate limit for both endpoints: the host posted this sample already.
    clock.now += 0.5
    assert post_v2(client, TOKEN, values) == 429
    assert post(client, TOKEN, sample()) == 429
    clock.now += 1
    assert post_v2(client, TOKEN, values) == 204
    clock.now += 0.5
    assert post_v2(client, DROPLET_TOKEN, values, host="admin-droplet") == 204
    hosts = host_map(client)
    assert hosts["dell-jw22zc3"].last_seen == clock.now - 0.5
    assert hosts["admin-droplet"].last_seen == clock.now


def test_v2_ingest_rejects_what_the_legacy_ingest_rejects(client: TestClient) -> None:
    values: dict[str, object] = dict(sample())
    # Only a Protobuf body is read as an envelope.
    assert post_v2(client, TOKEN, values, content_type="application/json") == 415
    assert post_v2(client, TOKEN, json.dumps(values).encode(), content_type="text/plain") == 415
    assert post_v2(client, TOKEN, values, content_type=f"{_PROTOBUF}; charset=binary") == 204

    assert post_v2(client, TOKEN, b"\xff\xff\xff") == 422
    assert post_v2(client, TOKEN, b"") == 422  # An empty envelope has no cpu_count.
    assert post_v2(client, TOKEN, dict(sample(cpu_pct=101.0))) == 422
    too_much: dict[str, object] = dict(sample(mem_used_bytes=2**40, mem_total_bytes=2**30))
    assert post_v2(client, TOKEN, too_much) == 422
    assert post_v2(client, TOKEN, {**values, "disk_janitor": {"overall_state": "nope"}}) == 422
    not_json = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    not_json.fleet.json = b"{"
    assert post_v2(client, TOKEN, not_json.SerializeToString()) == 422
    not_finite = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    not_finite.sample.load1 = float("nan")
    assert post_v2(client, TOKEN, not_finite.SerializeToString()) == 422

    oversized = pb.IngestEnvelope.FromString(agent_mod.encode_ingest_envelope(values))
    oversized.disk_janitor.json = b" " * INGEST_LIMITS.max_bytes
    assert post_v2(client, TOKEN, oversized.SerializeToString()) == 413


def test_v2_ingest_is_retired_together_with_the_legacy_ingest(clock: Clock) -> None:
    settings = Settings(token_hashes={"dell-jw22zc3": _hash(TOKEN)})
    app, _ = create_app(settings, clock=clock)
    with TestClient(app) as retired:
        assert post(retired, TOKEN, sample()) == 410
        # The agent reads 404 as "no Protobuf endpoint" and falls back to JSON.
        assert post_v2(retired, TOKEN, dict(sample())) == 404


def test_v2_ingest_updates_the_store_like_the_legacy_ingest(clock: Clock) -> None:
    legacy_client, legacy = _stream_dash(clock)
    v2_client, v2 = _stream_dash(clock)
    with legacy_client, v2_client:
        starts = legacy.store.cursor(), v2.store.cursor()
        for cpu_pct in (37.25, 61.5):
            clock.now += 5
            values = _full_sample(clock, cpu_pct=cpu_pct)
            assert post(legacy_client, TOKEN, values) == 204
            assert post_v2(v2_client, TOKEN, values, host=STREAM_HOST) == 204

        ours, theirs = v2.store.latest(STREAM_HOST), legacy.store.latest(STREAM_HOST)
        assert ours is not None
        assert theirs is not None
        assert ours.ts == theirs.ts == clock.now
        _assert_same(
            ours.model_dump(mode="json", exclude_none=True),
            theirs.model_dump(mode="json", exclude_none=True),
        )
        # A cold block travels as its JSON, so it is exact; power is float32.
        assert ours.fleet == theirs.fleet
        assert ours.fleet is not None
        assert ours.deploy_status == theirs.deploy_status
        assert ours.deploy_status is not None
        store, expected = v2.store, legacy.store
        assert store.latest_btrfs_layers(STREAM_HOST) == expected.latest_btrfs_layers(STREAM_HOST)
        assert store.latest_disk_janitor(STREAM_HOST) == expected.latest_disk_janitor(STREAM_HOST)
        assert store.latest_deploy_mode(STREAM_HOST) == expected.latest_deploy_mode(STREAM_HOST)
        power, expected_power = store.latest_power(STREAM_HOST), expected.latest_power(STREAM_HOST)
        assert power is not None
        assert expected_power is not None
        _assert_same(
            power.model_dump(mode="json", exclude_none=True),
            expected_power.model_dump(mode="json", exclude_none=True),
        )

        # Both stores publish the same events, and keep the same history.
        for index in (1, 2):
            event = _legacy_event(_read_chunks(v2, "/api/stream", starts[1], 3)[index])
            reference = _legacy_event(_read_chunks(legacy, "/api/stream", starts[0], 3)[index])
            _assert_same(event, reference)
        _assert_same(
            v2.store.history(STREAM_HOST, 0.0).model_dump(mode="json", exclude_none=True),
            legacy.store.history(STREAM_HOST, 0.0).model_dump(mode="json", exclude_none=True),
        )


def test_hot_only_samples_keep_the_cold_state_and_publish_only_the_hot_sample(
    clock: Clock,
) -> None:
    client, dash = _stream_dash(clock)
    gate = agent_mod.ColdTelemetryGate()
    gated = ("power", "fleet", "deploy_status", *_COLD_JSON_BLOCKS)
    with client:
        start = dash.store.cursor()
        sent: list[dict[str, object]] = []
        for tick in range(3):
            clock.now += 5
            payload = gate.apply(_full_sample(clock), clock.now)
            # Odd ticks go to the legacy endpoint: the gate works with either format.
            status = post(client, TOKEN, payload) if tick % 2 else post_v2(client, TOKEN, payload)
            assert status == 204
            gate.settle(status, clock.now)
            sent.append(payload)
        assert set(gated) <= set(sent[0])
        assert not set(gated) & set(sent[1])
        assert not set(gated) & set(sent[2])

        # The newest sample holds no cold block; the store still does.
        latest = dash.store.latest(STREAM_HOST)
        assert latest is not None
        assert latest.power is None
        assert latest.disk_janitor is None
        power = dash.store.latest_power(STREAM_HOST)
        assert power is not None
        assert power.cpu_cap_w == 190.0
        assert dash.store.latest_disk_janitor(STREAM_HOST) is not None
        assert dash.store.latest_btrfs_layers(STREAM_HOST) is not None
        assert dash.store.latest_deploy_mode(STREAM_HOST) is not None
        assert dash.store.latest_fleet(STREAM_HOST, clock.now) is not None
        assert dash.store.latest_deploy_status(STREAM_HOST, clock.now) is not None
        status_now = next(s for s in dash.host_statuses(clock.now) if s.host.id == STREAM_HOST)
        assert status_now.power == power
        assert status_now.disk_janitor is not None

        # Legacy stream: the unchanged cold JSON is not broadcast again.
        first, second, third = (
            _obj(_legacy_event(chunk)["sample"])
            for chunk in _read_chunks(dash, "/api/stream", start, 4)[1:]
        )
        assert set(gated) <= set(first)
        for hot in (second, third):
            assert not set(gated) & set(hot)
            assert hot["cpu_pct"] == 42.5
            assert "diagnostics" in hot
            assert "gh_lanes" in hot
        hot_bytes, full_bytes = len(json.dumps(third)), len(json.dumps(first))
        assert hot_bytes < full_bytes

        # Protobuf stream: only the hot SampleDelta, and a new connection gets the cold state.
        chunks = _read_chunks(dash, "/api/v2/stream", start, 4)
        for chunk in chunks[2:]:
            assert [frame.WhichOneof("payload") for _, frame in _frames(chunk)] == ["sample"]
        cold_chunk, _ = _read_chunks(dash, "/api/v2/stream", None, 2)
        ((_, cold_frame),) = _frames(cold_chunk)
        assert cold_frame.cold_state.power.cpu_cap_w == 190.0
        assert set(_COLD_JSON_BLOCKS) <= set(cold_frame.cold_state.json_blocks)
