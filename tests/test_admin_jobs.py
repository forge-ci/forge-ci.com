from __future__ import annotations

import json
from typing import TYPE_CHECKING

from forge_metrics_agent import admin_units, attach_admin_jobs, quick_runner_counts

if TYPE_CHECKING:
    from pathlib import Path


def test_snapshot_distinguishes_completed_running_and_failed_jobs() -> None:
    last = {"finished_at": 90, "result": "success"}
    properties = """Id=forge-pool-watch.service
LoadState=loaded
Type=oneshot
ActiveState=activating
SubState=start
InactiveExitTimestampMonotonic=10000000

Id=forge-backup.service
LoadState=loaded
Type=oneshot
ActiveState=failed
SubState=failed
InactiveExitTimestampMonotonic=3000000
InactiveEnterTimestampMonotonic=5500000
ExecMainCode=1
ExecMainStatus=7
Result=exit-code

Id=forge-backup.timer
LoadState=loaded
ActiveState=active
SubState=waiting"""
    watch, backup, timer = admin_units(properties, 100, {"forge-pool-watch.service": last})
    assert watch["last_run"] == last
    assert watch["active"] == "activating"
    assert backup["last_run"] == {
        "finished_at": 105.5,
        "duration_s": 2.5,
        "result": "exit-code",
        "exit_status": 7,
    }
    assert backup["active"] == "failed"
    assert timer["last_run"] is None


def test_quick_runner_count_deduplicates_workers_and_ignores_other_scopes(tmp_path: Path) -> None:
    for pid, comm, group in (
        ("1", "Runner.Listener", "/forge.slice/forge-quick.slice/docker-idle.scope"),
        ("2", "Runner.Listener", "/forge.slice/forge-quick.slice/docker-busy.scope"),
        ("3", "Runner.Worker", "/forge.slice/forge-quick.slice/docker-busy.scope"),
        ("4", "Runner.Worker", "/forge.slice/forge-quick.slice/docker-busy.scope/child"),
        ("5", "Runner.Worker", "/other.slice/docker-outside.scope"),
    ):
        directory = tmp_path / pid
        directory.mkdir()
        (directory / "comm").write_text(comm)
        (directory / "cgroup").write_text(f"0::{group}\n")
    assert quick_runner_counts(tmp_path) == (2, 1)


def test_only_fresh_admin_snapshots_are_attached(tmp_path: Path) -> None:
    path = tmp_path / "jobs.json"
    snapshot: dict[str, object] = {
        "observed_at": 56,
        "units": [],
        "quick_online": 0,
        "quick_busy": 0,
    }
    path.write_text(json.dumps(snapshot))
    values: dict[str, object] = {}
    attach_admin_jobs(values, "dell-jw22zc3", path, 60)
    attach_admin_jobs(values, "admin-droplet", path, 90)
    assert values == {}
    attach_admin_jobs(values, "admin-droplet", path, 60)
    assert values == {"admin_jobs": snapshot}


def test_attach_admin_jobs_validates_and_filters_untrusted_fields(tmp_path: Path) -> None:
    path = tmp_path / "jobs.json"
    path.write_text(
        json.dumps(
            {
                "observed_at": 58,
                "quick_online": 2,
                "quick_busy": 1,
                "unexpected_top_key": "must-be-dropped",
                "units": [
                    {
                        "name": "forge-pool-watch.service",
                        "active": "active",
                        "sub": "running",
                        "oneshot": False,
                        "last_run": {
                            "finished_at": 50.0,
                            "duration_s": 1.5,
                            "result": "success",
                            "exit_status": 0,
                            "extra_run_key": True,
                        },
                        "extra_unit_key": 123,
                    },
                    {
                        "name": "forge-backup.service",
                        "active": "failed",
                        "sub": "failed",
                        "oneshot": True,
                        # Missing duration_s -> last_run dropped cleanly to None
                        "last_run": {"finished_at": 50.0, "result": "failed"},
                    },
                    {
                        "name": "invalid unit name!",
                        "active": "active",
                        "sub": "running",
                        "oneshot": False,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    values: dict[str, object] = {}
    attach_admin_jobs(values, "admin-droplet", path, 60)
    assert values == {
        "admin_jobs": {
            "observed_at": 58,
            "quick_online": 2,
            "quick_busy": 1,
            "units": [
                {
                    "name": "forge-pool-watch.service",
                    "active": "active",
                    "sub": "running",
                    "oneshot": False,
                    "last_run": {
                        "finished_at": 50.0,
                        "duration_s": 1.5,
                        "result": "success",
                        "exit_status": 0,
                    },
                },
                {
                    "name": "forge-backup.service",
                    "active": "failed",
                    "sub": "failed",
                    "oneshot": True,
                    "last_run": None,
                },
            ],
        }
    }

    # Missing required quick_online fails open and attaches nothing.
    path.write_text(json.dumps({"observed_at": 59, "units": []}), encoding="utf-8")
    broken: dict[str, object] = {}
    attach_admin_jobs(broken, "admin-droplet", path, 60)
    assert broken == {}
