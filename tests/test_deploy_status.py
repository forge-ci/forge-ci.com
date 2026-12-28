"""gh-runner#743: the dispatcher's ``deploy`` block, forwarded by the agent and
read by the fleet policy so a stale ``done`` or a pre-check lock is not misread."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
from pydantic import ValidationError

from forge_dash.fleet_policy import DeployStatus, DeployVerdictKind, deploy_verdict, fleet_host
from forge_dash.models import IngestSample
from forge_metrics_agent import HostIngestPayload, read_deploy_status

if TYPE_CHECKING:
    from pathlib import Path

NOW = 1_796_500_000
TARGET = "/nix/store/" + "a" * 32 + "-nixos-system-dell-fsx3mn2-26.05"
OLD = "/nix/store/" + "b" * 32 + "-nixos-system-dell-fsx3mn2-26.05"


def block(**fields: object) -> dict[str, object]:
    return {"observed_at": NOW, "active_jobs": 1, "drain": {"present": False}, **fields}


def test_stale_done_is_not_converged() -> None:
    status = DeployStatus.model_validate(
        block(
            phase="done",
            deploy_id="dm-1",
            target_system=TARGET,
            current_system=OLD,
            converged=False,
        )
    )
    verdict = deploy_verdict(status)
    assert verdict.kind is DeployVerdictKind.NOT_CONVERGED
    assert "dm-1" in verdict.summary


def test_done_and_running_target_is_converged() -> None:
    status = DeployStatus.model_validate(
        block(
            phase="done",
            deploy_id="dm-2",
            target_system=TARGET,
            current_system=TARGET,
            converged=True,
        )
    )
    assert deploy_verdict(status).kind is DeployVerdictKind.CONVERGED


def test_done_without_target_is_not_success() -> None:
    assert (
        deploy_verdict(DeployStatus.model_validate(block(phase="done"))).kind
        is DeployVerdictKind.NOT_CONVERGED
    )


def test_lock_without_intent_is_a_precheck() -> None:
    status = DeployStatus.model_validate(
        block(phase="idle", intent_present=False, lock={"state": "switching", "autonomous": False})
    )
    assert deploy_verdict(status).kind is DeployVerdictKind.PRECHECK_LOCK


def test_waiting_capacity_names_blocker() -> None:
    status = DeployStatus.model_validate(
        block(
            phase="waiting_capacity",
            blocked_by="peer dell-jw22zc3: janitor prune",
            deadline=NOW + 900,
        )
    )
    verdict = deploy_verdict(status)
    assert (verdict.kind, "janitor prune" in verdict.summary) == (DeployVerdictKind.WAITING, True)


@pytest.mark.parametrize(
    ("phase", "kind"),
    [
        ("switching", DeployVerdictKind.IN_PROGRESS),
        ("draining", DeployVerdictKind.IN_PROGRESS),
        ("failed", DeployVerdictKind.FAILED),
        ("idle", DeployVerdictKind.IDLE),
    ],
)
def test_phase_verdicts(phase: str, kind: DeployVerdictKind) -> None:
    assert deploy_verdict(DeployStatus.model_validate(block(phase=phase))).kind is kind


def test_a_drain_names_its_blockers_and_how_long_it_has_waited() -> None:
    """gh-runner#1313: "draining: waiting on 1 job (X, 74 min)", not a bare phase."""
    one = DeployStatus.model_validate(
        block(
            phase="draining",
            deploy_id="r1-2",
            started_at=NOW - 74 * 60 - 5,
            blocked_by="zccache Cache Cleanup",
        )
    )
    assert (
        deploy_verdict(one).summary
        == "draining: waiting on 1 job (zccache Cache Cleanup, 74 min) (r1-2)"
    )
    many = DeployStatus.model_validate(
        block(phase="draining", started_at=NOW - 60, blocked_by="a, b, c, d, e")
    )
    assert deploy_verdict(many).summary.startswith(
        "draining: waiting on 5 jobs (a, b, c, +2 more, 1 min)"
    )
    bare = DeployStatus.model_validate(block(phase="draining", started_at=NOW - 600))
    assert deploy_verdict(bare).summary == "draining (10 min) (no deploy_id)"
    assert deploy_verdict(bare).kind is DeployVerdictKind.IN_PROGRESS


def test_post_switch_checks_are_named() -> None:
    status = DeployStatus.model_validate(
        block(phase="verifying", deploy_id="r1-2", started_at=NOW - 240)
    )
    assert deploy_verdict(status).summary == "post-switch checks (4 min) (r1-2)"


def test_bad_values_rejected() -> None:
    with pytest.raises(ValidationError):
        DeployStatus.model_validate(block(target_system="/etc/passwd"))
    with pytest.raises(ValidationError):
        DeployStatus.model_validate(block(phase="exploding"))


def test_fleet_host_carries_status_and_verdict_only_when_online() -> None:
    status = DeployStatus.model_validate(block(phase="switching", deploy_id="dm-3"))
    host = fleet_host(
        "dell-fsx3mn2",
        online=True,
        observation=None,
        now=NOW,
        dispatcher=None,
        deploy_status=status,
    )
    assert host.deploy_status == status
    assert host.deploy_verdict is not None
    assert host.deploy_verdict.kind is DeployVerdictKind.IN_PROGRESS
    off = fleet_host(
        "dell-fsx3mn2",
        online=False,
        observation=None,
        now=NOW,
        dispatcher=None,
        deploy_status=status,
    )
    assert (off.deploy_status, off.deploy_verdict) == (None, None)


def test_agent_reads_block_from_lane_report_and_server_accepts_it(tmp_path: Path) -> None:
    path = tmp_path / "lane-report.json"
    assert read_deploy_status(path, NOW) is None
    deploy = block(
        phase="done",
        deploy_id="dm-1",
        target_system=TARGET,
        current_system=TARGET,
        converged=True,
        intent_present=False,
        drain={"present": True, "owner": "deploy-mode", "seconds_left": 30, "expired": False},
    )
    path.write_text(json.dumps({"updated_at": NOW, "lanes": [], "deploy": deploy}))
    got = read_deploy_status(path, NOW + 5)
    assert got == deploy
    assert read_deploy_status(path, NOW + 3600) is None  # stale
    payload = HostIngestPayload(
        cpu_pct=1.0,
        cpu_count=4,
        load1=0.1,
        load5=0.1,
        load15=0.1,
        mem_total_bytes=1 << 30,
        mem_used_bytes=1 << 20,
        swap_total_bytes=0,
        swap_used_bytes=0,
        net_rx_bps=0.0,
        net_tx_bps=0.0,
        disk_read_bps=0.0,
        disk_write_bps=0.0,
        uptime_s=10.0,
        deploy_status=got,
    ).to_wire()
    sample = IngestSample.model_validate(payload)
    assert sample.deploy_status is not None
    assert sample.deploy_status.converged is True
