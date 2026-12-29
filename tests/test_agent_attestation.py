from __future__ import annotations

import json
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from typing import cast

import pytest

import forge_metrics_agent as agent_mod
from forge_dash.models import (
    IngestSample,
)
from forge_metrics_agent import (
    GATE_SNAPSHOT,
    AttestationScanner,
    AttestationStage,
    Task,
    is_attestation_server,
    is_remote_gate_worker,
    journalctl_tail,
    parse_gate_journal,
    parse_task,
    remote_gates_snapshot_path,
    scrub_output_text,
    short_command,
    snapshot_remote_gates,
    systemctl,
)


def _task(  # noqa: PLR0913, PLR0917
    root: Path,
    pid: int,
    ppid: int,
    comm: str,
    ticks: int,
    argv: list[str],
    start: int = 1000,
) -> None:
    d = root / str(pid)
    d.mkdir(exist_ok=True)
    fields = ["S", str(ppid), *["0"] * 9, str(ticks), "0", *["0"] * 6, str(start), "0", "0"]
    _ = (d / "stat").write_text(f"{pid} ({comm}) {' '.join(fields)}\n")
    _ = (d / "cmdline").write_bytes(b"\0".join(a.encode() for a in argv) + b"\0")


def test_parse_task_handles_spaces_in_comm() -> None:
    task = parse_task(7, "7 (a (b) c) S 3 0 0 0 0 0 0 0 0 0 11 4 0 0 0 0 0 0 99 0 0\n")
    assert task == Task(7, 3, "a (b) c", 15, 99)
    assert parse_task(7, "garbage") is None


def test_attestation_scanner_finds_requests_and_daemon_compiles(tmp_path: Path) -> None:
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    scanner = AttestationScanner(tmp_path)
    assert scanner.scan(100, 20.0, 1.0) is None  # no server: nothing to report

    def write(clippy_ticks: int, rustc_ticks: int) -> None:
        _task(tmp_path, 10, 1, "soldr", 0, [worker, "remote", "serve", "--listen", "x"])
        _task(tmp_path, 11, 10, "soldr", clippy_ticks, [worker, "cargo", "clippy", "-p", "clud"])
        _task(tmp_path, 12, 10, "soldr-broker", 0, [])  # zombie broker: ignored
        _task(tmp_path, 20, 1, "soldr-daemon", 0, ["/x/soldr-daemon"])
        _task(
            tmp_path, 21, 20, "rustc", rustc_ticks, ["rustc", "/home/u/forge-ci-paired-worker-1/s"]
        )
        _task(tmp_path, 22, 20, "rustc", 500, ["rustc", "/home/other/src"])  # not attestation
        _task(tmp_path, 30, 1, "soldr", 0, ["/home/u/pilot/soldr", "remote", "serve"])

    write(0, 0)
    first = scanner.scan(100, 20.0, 1.0)
    assert first is not None
    assert first["running"] == 1
    assert first["cpu_pct"] == 0.0  # first sighting has no baseline
    write(30, 20)
    snap = scanner.scan(100, 20.0, 2.0)
    assert snap == {
        "running": 1,
        "cpu_pct": 50.0,
        "requests": [
            {
                "command": "soldr cargo clippy -p clud",
                "crate": "clud",
                "elapsed_s": 10.0,
                "cpu_pct": 50.0,
            }
        ],
        "observed_at": 2.0,
    }
    assert short_command(["/a/b", "x" * 300]).endswith("…")


def test_attestation_scanner_counts_new_short_lived_compilers_and_daemon_own_ticks(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    now = 1_796_200_000.0
    session_a = "a" * 32

    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    _task(proc_root, 20, 1, "soldr-daemon", 10, ["/x/soldr-daemon"])
    # Existing paired compile child
    _task(
        proc_root,
        21,
        20,
        "rustc",
        5,
        ["rustc", "--crate-name", "soldr_cli", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
    )
    # Unrelated compile under shared daemon: must be excluded
    _task(proc_root, 22, 20, "rustc", 500, ["rustc", "/home/other/src/main.rs"])

    snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "observed_unix_ms": int(now * 1000),
        "active": [
            {
                "session": session_a,
                "action": "lint",
                "crate_name": "soldr-cli",
                "started_unix_ms": int((now - 15) * 1000),
            }
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")

    scanner = AttestationScanner(proc_root, hz=100, snapshot_dir=snap_dir)
    first = scanner.scan(100, 20.0, now)
    assert first is not None
    assert first["cpu_pct"] == 0.0

    # Second scan at uptime 25.0s:
    # - soldr-daemon itself accumulates +10 ticks (10 -> 20)
    # - existing rustc accumulates +15 ticks (5 -> 20)
    # - a brand-new short-lived dylint-driver-real spawned at uptime 22.0s (start=2200 >= 1950)
    #   with 35 ticks must contribute all 35 ticks instead of 0
    # - a pre-existing process seen for the first time (start=500 < 1950) must still contribute 0
    _task(proc_root, 20, 1, "soldr-daemon", 20, ["/x/soldr-daemon"])
    _task(
        proc_root,
        21,
        20,
        "rustc",
        20,
        ["rustc", "--crate-name", "soldr_cli", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
    )
    _task(
        proc_root,
        23,
        20,
        "dylint-driver-real",
        35,
        ["dylint-driver-real", "/home/u/forge-ci-paired-worker-1/src/lib.rs"],
        start=2200,
    )
    _task(
        proc_root,
        24,
        20,
        "rustc",
        99,
        ["rustc", "/home/u/forge-ci-paired-worker-1/old.rs"],
        start=500,
    )

    second = scanner.scan(100, 25.0, now + 5.0)
    assert second is not None
    # 10 (soldr-daemon) + 15 (rustc) + 35 (new dylint-driver-real) = 60 ticks / 100 span = 60.0%
    assert second["cpu_pct"] == 60.0
    reqs = cast("list[dict[str, object]]", second["requests"])
    assert len(reqs) == 1
    assert reqs[0]["cpu_pct"] == 60.0


def test_attestation_scanner_attributes_broker_and_daemon_cpu_to_active_paired_requests(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/u/forge-ci-paired-worker-1/worker-attestation-abc-bin/soldr"
    now = 1_796_200_100.0
    session_a = "1" * 32
    session_b = "2" * 32

    # Broker -> soldr-daemon -> rustc/dylint subtree under paired server (no direct requests)
    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    _task(proc_root, 12, 10, "soldr-broker", 0, [worker, "broker"])
    _task(proc_root, 13, 12, "soldr-daemon", 0, ["/usr/bin/soldr-daemon"])
    _task(
        proc_root,
        14,
        13,
        "rustc",
        0,
        ["rustc", "--crate-name", "soldr_cli", "src/main.rs"],
    )

    snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "observed_unix_ms": int(now * 1000),
        "active": [
            {
                "session": session_a,
                "action": "lint",
                "crate_name": "soldr-cli",
                "started_unix_ms": int((now - 30) * 1000),
            },
            {
                "session": session_b,
                "action": "lint",
                "crate_name": "bosn",
                "started_unix_ms": int((now - 10) * 1000),
            },
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")

    scanner = AttestationScanner(proc_root, hz=100, snapshot_dir=snap_dir)
    first = scanner.scan(100, 100.0, now)
    assert first is not None
    assert first["running"] == 2
    assert first["cpu_pct"] == 0.0

    # Second scan:
    # - soldr-broker: +4 ticks (unmatched -> split 2 + 2)
    # - soldr-daemon: +6 ticks (unmatched -> split 3 + 3)
    # - rustc --crate-name soldr_cli: +30 ticks (matched to session_a)
    # - new short-lived dylint-driver-real for session_b: +20 ticks (matched by session)
    _task(proc_root, 12, 10, "soldr-broker", 4, [worker, "broker"])
    _task(proc_root, 13, 12, "soldr-daemon", 6, ["/usr/bin/soldr-daemon"])
    _task(
        proc_root,
        14,
        13,
        "rustc",
        30,
        ["rustc", "--crate-name", "soldr_cli", "src/main.rs"],
    )
    _task(
        proc_root,
        15,
        13,
        "dylint-driver-real",
        20,
        ["dylint-driver-real", f"--out-dir=/tmp/{session_b}/deps"],
        start=10200,
    )

    second = scanner.scan(100, 105.0, now + 5.0)
    assert second is not None
    assert second["running"] == 2
    # Total ticks: 4 + 6 + 30 + 20 = 60 -> 60.0%
    assert second["cpu_pct"] == 60.0
    reqs = cast("list[dict[str, object]]", second["requests"])
    by_session = {cast("str", r["session"]): r for r in reqs}
    # session_a: 30 (crate match) + 5 (half of 10 unmatched) = 35.0%
    assert by_session[session_a]["cpu_pct"] == 35.0
    # session_b: 20 (session match) + 5 (half of 10 unmatched) = 25.0%
    assert by_session[session_b]["cpu_pct"] == 25.0


def test_ingest_model_accepts_attestation() -> None:
    base = {
        "cpu_pct": 1.0,
        "cpu_count": 2,
        "load1": 0.0,
        "load5": 0.0,
        "load15": 0.0,
        "mem_total_bytes": 1,
        "mem_used_bytes": 0,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
        "uptime_s": 1.0,
    }
    request = {"command": "soldr test -p clud", "crate": "clud", "elapsed_s": 3.0, "cpu_pct": 9.0}
    attestation = {
        "running": 1,
        "cpu_pct": 50.0,
        "observed_at": 2.0,
        "requests": [request],
    }
    sample = IngestSample.model_validate({**base, "attestation": attestation})
    assert sample.attestation is not None
    assert sample.attestation.requests[0].crate == "clud"
    assert sample.attestation.slots is None
    with_slots = IngestSample.model_validate({**base, "attestation": {**attestation, "slots": 29}})
    assert with_slots.attestation is not None
    assert with_slots.attestation.slots == 29
    with pytest.raises(ValueError, match="slots"):
        _ = IngestSample.model_validate({**base, "attestation": {**attestation, "slots": 0}})
    with pytest.raises(ValueError, match="crate"):
        _ = IngestSample.model_validate(
            {
                **base,
                "attestation": {
                    **attestation,
                    "requests": [{**request, "crate": "a b"}],
                },
            }
        )


def test_is_attestation_server_matches_real_paired_workers_and_rejects_local_pilot() -> None:
    assert is_attestation_server(
        [
            "/home/niteris/forge-ci-paired-worker-205f947/worker-metadata-2f9104f-bin/soldr",
            "remote",
            "serve",
            "--forge-key-file",
            "/etc/forge-grant.key",
        ]
    )
    assert is_attestation_server(
        ["/var/lib/soldr-dist/bin/soldr", "remote", "serve", "--forge-key-file", "/etc/key"]
    )
    assert not is_attestation_server(["/home/u/pilot/soldr", "remote", "serve"])
    assert is_remote_gate_worker(
        [
            "/nix/store/x/bin/python3.13",
            "/var/lib/soldr-dist/state/gates/--github-com-forge-ci-soldr-abc/deadbeef/worker.py",
            "/var/lib/soldr-dist/state/gates/--github-com-forge-ci-soldr-abc/deadbeef/job.json",
        ]
    )


def test_scrub_output_text_redacts_secrets_and_strips_ansi() -> None:
    parts = [
        "\x1b[31merror:\x1b[0m Authorization: Bearer secret-value-123",
        "SOLDR_ATTESTATION_WRITE_TOKEN=mysecret999",
        "ghp_abcdef1234567890",
    ]
    cleaned = scrub_output_text(" ".join(parts))
    assert "error:" in cleaned
    assert "secret-value-123" not in cleaned
    assert "mysecret999" not in cleaned
    assert "ghp_abcdef1234567890" not in cleaned
    assert "SOLDR_ATTESTATION_WRITE_TOKEN=[REDACTED]" in cleaned


def test_attestation_scanner_merges_live_snapshot_over_sixteen_requests(tmp_path: Path) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    snap_dir = tmp_path / "snap"
    snap_dir.mkdir()
    worker = "/home/niteris/forge-ci-paired-worker-205f947/worker-metadata-2f9104f-bin/soldr"
    _task(proc_root, 10, 1, "soldr", 0, [worker, "remote", "serve", "--forge-key-file", "/k"])
    now = 1_796_100_000.0
    active = [
        {
            "session": f"{idx:032x}",
            "action": "cargo-clippy",
            "crate_name": f"crate-{idx}",
            "target": "x86_64-unknown-linux-gnu",
            "repo": "forge-ci/soldr",
            "branch": "main",
            "commit": "abcdef0123456789abcdef0123456789abcdef01",
            "slot": idx % 4,
            "stage": "command",
            "started_unix_ms": int((now - 10 - idx) * 1000),
            "stage_started_unix_ms": int((now - 5) * 1000),
            "lock_ms": 2,
            "preparation_ms": 14,
            "output_lines_total": 2,
            "output_truncated": False,
            "output_tail": [
                {"t_ms": 100, "stream": "stdout", "text": "Checking crate"},
                {"t_ms": 200, "stream": "stderr", "text": "Bearer topsecretvalue12345"},
            ],
        }
        for idx in range(20)
    ]
    paired_snapshot = {
        "version": 1,
        "worker": "dell-fsx3mn2",
        "worker_version": "0.9.64",
        "observed_unix_ms": int(now * 1000),
        "pipeline": {
            "stats_configured": True,
            "stats_origin": "https://signal.forge-ci.com",
            "outbox_pending": 1,
            "last_delivery_ok_unix_ms": int((now - 3) * 1000),
            "last_delivery_error": None,
        },
        "active": active,
        "recent": [
            {
                "session": "f" * 32,
                "action": "build",
                "crate_name": "soldr-cli",
                "target": "x86_64-unknown-linux-gnu",
                "repo": "forge-ci/soldr",
                "branch": "feat/attestation-ui",
                "commit": "0123456789abcdef0123456789abcdef01234567",
                "slot": 2,
                "exit_code": 0,
                "started_unix_ms": int((now - 60) * 1000),
                "finished_unix_ms": int((now - 40) * 1000),
                "timing": {
                    "lock_ms": 1,
                    "preparation_ms": 20,
                    "command_ms": 19500,
                    "postprocessing_ms": 400,
                    "worker_ms": 19921,
                    "publication_ms": 79,
                },
                "output_lines_total": 1,
                "output_truncated": False,
                "output_tail": [{"t_ms": 19000, "stream": "stdout", "text": "Finished dev"}],
            }
        ],
    }
    (snap_dir / "paired-worker.json").write_text(json.dumps(paired_snapshot), encoding="utf-8")
    scanner = AttestationScanner(proc_root, snapshot_dir=snap_dir)
    result = scanner.scan(100, 1000.0, now)
    assert result is not None
    assert result["running"] == 20
    raw_requests = result["requests"]
    assert isinstance(raw_requests, list)
    requests = cast("list[dict[str, object]]", raw_requests)
    assert len(requests) == 20
    first = requests[0]
    assert first["stage"] == "command"
    raw_tail = first["output_tail"]
    assert isinstance(raw_tail, list)
    tail = cast("list[dict[str, object]]", raw_tail)
    assert all("topsecretvalue12345" not in str(line.get("text", "")) for line in tail)
    base = {
        "cpu_pct": 12.0,
        "cpu_count": 32,
        "load1": 2.0,
        "load5": 1.5,
        "load15": 1.0,
        "mem_total_bytes": 1000,
        "mem_used_bytes": 500,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "net_rx_bps": 0.0,
        "net_tx_bps": 0.0,
        "disk_read_bps": 0.0,
        "disk_write_bps": 0.0,
        "uptime_s": 1000.0,
    }
    validated = IngestSample.model_validate({**base, "attestation": result})
    assert validated.attestation is not None
    assert validated.attestation.running == 20
    assert len(validated.attestation.requests) == 20
    assert validated.attestation.requests[0].repo == "forge-ci/soldr"
    assert validated.attestation.requests[0].branch == "main"
    assert validated.attestation.requests[0].commit == "abcdef0123456789abcdef0123456789abcdef01"
    assert validated.attestation.requests[0].slot == 3
    assert validated.attestation.pipeline is not None
    assert validated.attestation.pipeline.worker_version == "0.9.64"
    assert validated.attestation.pipeline.outbox_pending == 1
    assert len(validated.attestation.recent) == 1
    assert validated.attestation.recent[0].repo == "forge-ci/soldr"
    assert validated.attestation.recent[0].branch == "feat/attestation-ui"
    assert validated.attestation.recent[0].slot == 2
    assert validated.attestation.recent[0].output_tail[0].text == "Finished dev"


def test_parse_gate_journal_tracks_stage_and_streams() -> None:
    stage, tail = parse_gate_journal(
        [
            "[setup] gate soldr ok",
            "[dylint] probing driver",
            "[rust] Compiling soldr-cli",
            "error[E0425]: cannot find value",
        ]
    )
    assert stage is AttestationStage.GATE
    assert len(tail) == 4
    assert tail[-1]["stream"] == "stderr"


def test_paired_worker_idle_snapshot_retains_pipeline_and_recent_but_not_stale_active(
    tmp_path: Path,
) -> None:
    proc_root = tmp_path / "proc"
    proc_root.mkdir()
    server_dir = proc_root / "4200"
    server_dir.mkdir()
    _ = (server_dir / "stat").write_text(
        "4200 (soldr) S 1 4200 4200 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0\n"
    )
    _ = (server_dir / "cmdline").write_bytes(
        b"/home/niteris/forge-ci-paired-worker/soldr\x00remote\x00serve\x00--forge-key-file\x00/k\x00"
    )
    snap_dir = tmp_path / "run-attest"
    snap_dir.mkdir()
    now = 1_800_000_000.0
    four_hours_ago_ms = int((now - 4 * 3600.0) * 1000)
    (snap_dir / "paired-worker.json").write_text(
        json.dumps(
            {
                "version": 1,
                "worker_version": "0.9.64",
                "observed_unix_ms": four_hours_ago_ms,
                "pipeline": {
                    "stats_configured": True,
                    "stats_origin": "https://signal.forge-ci.com",
                    "outbox_pending": 0,
                    "last_delivery_ok_unix_ms": four_hours_ago_ms,
                },
                "active": [
                    {
                        "session": "stale-session-1234",
                        "action": "lint",
                        "started_unix_ms": four_hours_ago_ms,
                    }
                ],
                "recent": [
                    {
                        "session": "done-session-5678",
                        "action": "lint",
                        "exit_code": 0,
                        "started_unix_ms": four_hours_ago_ms - 5000,
                        "finished_unix_ms": four_hours_ago_ms,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    scanner = AttestationScanner(proc_root, snapshot_dir=snap_dir)
    result = scanner.scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    # Stale active entry (>120s) is NOT resurrected, while pipeline and recent stay visible.
    assert result["running"] == 0
    assert result["requests"] == []
    pipeline = result.get("pipeline")
    assert pipeline is not None
    assert pipeline.get("stats_configured") is True
    recent = result.get("recent")
    assert recent is not None
    assert len(recent) == 1
    assert recent[0]["session"] == "done-session-5678"


def _idle_paired_worker(tmp_path: Path, snapshot: dict[str, object]) -> AttestationScanner:
    proc_root = tmp_path / "proc"
    server_dir = proc_root / "4200"
    server_dir.mkdir(parents=True)
    _ = (server_dir / "stat").write_text(
        "4200 (soldr) S 1 4200 4200 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0\n"
    )
    _ = (server_dir / "cmdline").write_bytes(
        b"/home/niteris/forge-ci-paired-worker/soldr\x00remote\x00serve\x00--forge-key-file\x00/k\x00"
    )
    snap_dir = tmp_path / "run-attest"
    snap_dir.mkdir()
    _ = (snap_dir / "paired-worker.json").write_text(json.dumps(snapshot), encoding="utf-8")
    return AttestationScanner(proc_root, snapshot_dir=snap_dir)


def test_fresh_empty_gates_do_not_mask_live_paired_child_or_revive_stale_slots(
    tmp_path: Path,
) -> None:
    now = 1_800_000_000.0
    stale_ms = int((now - 4 * 3600) * 1000)
    scanner = _idle_paired_worker(
        tmp_path,
        {
            "version": 1,
            "observed_unix_ms": stale_ms,
            "slot_limit": 29,
            "active": [
                {"session": "stale-session-1234", "action": "lint", "started_unix_ms": stale_ms}
            ],
        },
    )
    _ = (tmp_path / "run-attest" / "remote-gates.json").write_text(
        json.dumps({"version": 1, "observed_unix_ms": int(now * 1000), "active": []}),
        encoding="utf-8",
    )
    _task(tmp_path / "proc", 4201, 4200, "soldr", 0, ["soldr", "cargo", "clippy", "-p", "clud"])

    result = scanner.scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    assert result["running"] == 1
    requests = cast("list[dict[str, object]]", result["requests"])
    assert [request["command"] for request in requests] == ["soldr cargo clippy -p clud"]
    assert "slots" not in result


@pytest.mark.parametrize(
    ("age_s", "slot_limit", "expected"),
    [
        (5.0, 29, 29),  # an idle worker's heartbeat keeps the limit visible
        (5.0, None, None),  # a worker too old to publish it, or run with --slots 0
        (5.0, 0, None),
        (5.0, 1025, None),
        (5.0, "29", None),
        (4 * 3600.0, 29, None),  # a stale file may describe an earlier worker
    ],
)
def test_attestation_slots_come_only_from_a_live_worker_snapshot(
    tmp_path: Path, age_s: float, slot_limit: object, expected: int | None
) -> None:
    now = 1_800_000_000.0
    snapshot: dict[str, object] = {
        "version": 1,
        "worker_version": "0.9.66",
        "observed_unix_ms": int((now - age_s) * 1000),
        "pipeline": {"stats_configured": False},
        "active": [],
        "recent": [],
    }
    if slot_limit is not None:
        snapshot["slot_limit"] = slot_limit
    result = _idle_paired_worker(tmp_path, snapshot).scan(cpu_span=100, uptime_s=1000.0, now=now)
    assert result is not None
    assert result["running"] == 0
    assert result.get("slots") == expected
    assert ("slots" in result) is (expected is not None)


def test_systemctl_and_journalctl_resolve_from_path_for_nixos(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, ...]] = []

    def fake_which(name: str) -> str | None:
        return {
            "systemctl": "/run/current-system/sw/bin/systemctl",
            "journalctl": "/run/current-system/sw/bin/journalctl",
        }.get(name)

    def fake_run(
        cmd: tuple[str, ...],
        **kwargs: object,
    ) -> subprocess.CompletedProcess[str]:
        assert kwargs["capture_output"] is True
        assert kwargs["text"] is True
        assert kwargs["encoding"] == "utf-8"
        assert kwargs["errors"] == "replace"
        assert kwargs["timeout"] == agent_mod.SYSTEMCTL_TIMEOUT_S
        calls.append(cmd)
        if cmd[0].endswith("systemctl"):
            assert kwargs["check"] is True
            return subprocess.CompletedProcess(cmd, 0, stdout="soldr-gate-abc.service loaded\n")
        assert kwargs["check"] is False
        return subprocess.CompletedProcess(cmd, 0, stdout="[gate] compiling\n[FAIL] boom\n")

    monkeypatch.setattr(shutil, "which", fake_which)
    monkeypatch.setattr(subprocess, "run", fake_run)

    assert systemctl("list-units") == "soldr-gate-abc.service loaded\n"
    assert journalctl_tail("soldr-gate-abc.service", 10) == ["[gate] compiling", "[FAIL] boom"]
    assert calls[0][0] == "/run/current-system/sw/bin/systemctl"
    assert calls[1][0] == "/run/current-system/sw/bin/journalctl"

    def fake_missing(_name: str) -> str | None:
        return None

    monkeypatch.setattr(shutil, "which", fake_missing)
    assert systemctl("list-units") == "soldr-gate-abc.service loaded\n"
    assert journalctl_tail("soldr-gate-abc.service", 10) == ["[gate] compiling", "[FAIL] boom"]
    assert calls[2][0] == "/usr/bin/systemctl"
    assert calls[3][0] == "/usr/bin/journalctl"


def test_remote_gates_snapshot_path_env_precedence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FORGE_REMOTE_GATES_SNAPSHOT", raising=False)
    monkeypatch.delenv("FORGE_ATTESTATION_LIVE_DIR", raising=False)
    assert remote_gates_snapshot_path() == GATE_SNAPSHOT

    monkeypatch.setenv("FORGE_ATTESTATION_LIVE_DIR", "/run/custom-attestation")
    assert remote_gates_snapshot_path() == Path("/run/custom-attestation/remote-gates.json")

    monkeypatch.setenv("FORGE_REMOTE_GATES_SNAPSHOT", "/run/explicit-gates.json")
    assert remote_gates_snapshot_path() == Path("/run/explicit-gates.json")


def test_snapshot_remote_gates_writes_world_readable_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_systemctl(*args: str) -> str:
        if args[0] == "list-units":
            return "soldr-gate-sess123.service loaded active running soldr gate\n"
        if args[0] == "show":
            return (
                "Id=soldr-gate-sess123.service\n"
                "ActiveEnterTimestampMonotonic=5000000\n"
                "Description=python3 /var/lib/soldr-dist/state/gates/soldr/deadbeef/worker.py\n"
            )
        msg = f"unexpected systemctl args: {args}"
        raise AssertionError(msg)

    def fake_journalctl_tail(unit: str, lines: int = 40) -> list[str]:
        assert unit == "soldr-gate-sess123.service"
        assert lines > 0
        return ["[prepare] syncing", "[gate] running cargo test"]

    monkeypatch.setattr(agent_mod, "systemctl", fake_systemctl)
    monkeypatch.setattr(agent_mod, "journalctl_tail", fake_journalctl_tail)

    out = tmp_path / "attestation" / "remote-gates.json"
    snapshot_remote_gates(out)

    assert out.is_file()
    assert stat.S_IMODE(out.stat().st_mode) == 0o644
    payload = cast("dict[str, object]", json.loads(out.read_text(encoding="utf-8")))
    assert payload["version"] == 1
    assert isinstance(payload["observed_unix_ms"], int)
    active = cast("list[dict[str, object]]", payload["active"])
    assert len(active) == 1
    assert active[0]["action"] == "remote-gate"
    assert active[0]["stage"] == "gate"
    assert active[0]["output_lines_total"] == 2
    assert payload["recent"] == []


def test_snapshot_remote_gates_handles_timeout_and_preserves_existing_snapshot(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    out = tmp_path / "attestation" / "remote-gates.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    previous = '{"version":1,"observed_unix_ms":123456,"active":[],"recent":[]}'
    out.write_text(previous, encoding="utf-8")

    def timed_out_systemctl(*_args: str) -> str:
        raise subprocess.TimeoutExpired(cmd=("systemctl", "list-units"), timeout=10)

    monkeypatch.setattr(agent_mod, "systemctl", timed_out_systemctl)
    capsys.readouterr()

    snapshot_remote_gates(out)

    stderr = capsys.readouterr().err
    assert "TimeoutExpired" in stderr
    assert out.read_text(encoding="utf-8") == previous

    # CalledProcessError and OSError are also handled without corrupting the snapshot.
    for exc in (
        subprocess.CalledProcessError(1, ("systemctl", "list-units")),
        OSError("dbus unavailable"),
    ):

        def failing_systemctl(*_args: str, _exc: Exception = exc) -> str:
            raise _exc

        monkeypatch.setattr(agent_mod, "systemctl", failing_systemctl)
        capsys.readouterr()
        snapshot_remote_gates(out)
        assert type(exc).__name__ in capsys.readouterr().err
        assert out.read_text(encoding="utf-8") == previous


def test_journalctl_tail_handles_timeout_cleanly(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def timed_out_run(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
        raise subprocess.TimeoutExpired(cmd=("journalctl",), timeout=10)

    monkeypatch.setattr(subprocess, "run", timed_out_run)
    capsys.readouterr()

    assert journalctl_tail("soldr-gate-abc.service", 10) == []
    assert "TimeoutExpired" in capsys.readouterr().err


def test_standalone_remote_gates_snapshot_matches_agent_and_runs_without_full_agent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    standalone_path = Path(agent_mod.__file__ or "").with_name("remote_gates_snapshot.py")
    assert standalone_path.is_file()

    # Running standalone CLI with a stub systemctl on PATH exits 0 and writes valid JSON
    # without ever importing forge_metrics_agent.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    systemctl_stub = bin_dir / "systemctl"
    worker_path = "/var/lib/soldr-dist/state/gates/soldr/deadbeef/worker.py"
    systemctl_stub.write_text(
        "\n".join(
            [
                "#!/bin/sh",
                'if [ "$2" = "list-units" ]; then',
                '  printf "soldr-gate-sess42.service loaded active running soldr gate\\n"',
                'elif [ "$2" = "show" ]; then',
                '  printf "Id=soldr-gate-sess42.service\\n"',
                '  printf "ActiveEnterTimestampMonotonic=5000000\\n"',
                f'  printf "Description=python3 {worker_path}\\n"',
                "fi",
                "",
            ]
        ),
        encoding="utf-8",
    )
    systemctl_stub.chmod(0o755)
    journalctl_stub = bin_dir / "journalctl"
    journalctl_stub.write_text(
        '#!/bin/sh\nprintf "[prepare] syncing\\n[gate] compiling\\n"\n',
        encoding="utf-8",
    )
    journalctl_stub.chmod(0o755)

    out_standalone = tmp_path / "standalone-remote-gates.json"
    out_agent = tmp_path / "agent-remote-gates.json"
    env = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "FORGE_REMOTE_GATES_SNAPSHOT": str(out_standalone),
    }

    res_standalone = subprocess.run(  # noqa: S603
        (sys.executable, "-I", str(standalone_path)),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=10,
    )
    assert res_standalone.returncode == 0, res_standalone.stderr

    env_agent = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "FORGE_REMOTE_GATES_SNAPSHOT": str(out_agent),
    }
    res_agent = subprocess.run(  # noqa: S603
        (sys.executable, "-I", str(agent_mod.__file__), "--snapshot-remote-gates"),
        env=env_agent,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=10,
    )
    assert res_agent.returncode == 0, res_agent.stderr

    doc_standalone = cast("dict[str, object]", json.loads(out_standalone.read_text("utf-8")))
    doc_agent = cast("dict[str, object]", json.loads(out_agent.read_text("utf-8")))
    assert doc_standalone["version"] == doc_agent["version"] == 1
    assert doc_standalone["recent"] == doc_agent["recent"] == []
    active_s = cast("list[dict[str, object]]", doc_standalone["active"])
    active_a = cast("list[dict[str, object]]", doc_agent["active"])
    assert len(active_s) == len(active_a) == 1
    for field_name in (
        "session",
        "action",
        "crate_name",
        "stage",
        "commit",
        "output_lines_total",
        "output_truncated",
        "output_tail",
    ):
        assert active_s[0][field_name] == active_a[0][field_name]

    # Verify standalone script did not import forge_metrics_agent.
    monkeypatch.delitem(sys.modules, "remote_gates_snapshot", raising=False)
    check_code = "; ".join(
        [
            "import importlib.util, sys",
            f"spec = importlib.util.spec_from_file_location('rgs', {str(standalone_path)!r})",
            "assert spec is not None and spec.loader is not None",
            "mod = importlib.util.module_from_spec(spec)",
            "sys.modules['rgs'] = mod",
            "spec.loader.exec_module(mod)",
            "assert 'forge_metrics_agent' not in sys.modules",
        ]
    )
    res_check = subprocess.run(  # noqa: S603
        (sys.executable, "-I", "-c", check_code),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=10,
    )
    assert res_check.returncode == 0, res_check.stderr
