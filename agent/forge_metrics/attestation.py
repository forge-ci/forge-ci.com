"""Attestation process-tree scanner and live snapshot parser for forge-metrics-agent.

Standard library only (plus local ``remote_gates_snapshot`` and ``forge_metrics.types``).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, NewType, NotRequired, TypedDict, cast, final

from forge_metrics.types import RequestKind, nonneg_int, parse_enum, read_bounded_text
from remote_gates_snapshot import (
    ATTESTATION_SNAPSHOT_DIR,
    GATE_LIMITS,
    REMOTE_GATE_MARK,
    SAFE_COMMIT,
    SAFE_IDENT,
    SAFE_SHORT,
    AttestationStage,
    OutputStream,
    parse_gate_label_from_argv,
    scrub_output_text,
)

if TYPE_CHECKING:
    from collections.abc import Mapping
    from pathlib import Path

__all__ = [
    "ATTESTATION_IDLE_METADATA_MAX_AGE_S",
    "ATTESTATION_MARK",
    "ATTESTATION_SNAPSHOT_DIR",
    "ATTESTATION_SNAPSHOT_MAX_AGE_S",
    "CRATE_FLAG",
    "DELIVERY_LIMITS",
    "NEW_PROCESS_GRACE_S",
    "PAIRED_WORKER_MARK",
    "RUSTC_CRATE_FLAG",
    "SAFE_BRANCH",
    "SAFE_REPO",
    "SAFE_TARGET",
    "SNAPSHOT_LIMITS",
    "ActiveAttestationRecord",
    "ActiveAttestationWire",
    "AttestationAction",
    "AttestationArtifactMeta",
    "AttestationArtifactMetaWire",
    "AttestationOutputLineRecord",
    "AttestationOutputLineWire",
    "AttestationPipelineHealthRecord",
    "AttestationPipelineHealthWire",
    "AttestationReport",
    "AttestationReportWire",
    "AttestationScanner",
    "AttestationTimingsRecord",
    "AttestationTimingsWire",
    "DaemonCpuSample",
    "PairedProcCollection",
    "ParsedAttestationSnapshot",
    "RecentAttestationRecord",
    "RecentAttestationWire",
    "RequestKind",
    "Task",
    "TaskKey",
    "is_attestation_server",
    "is_remote_gate_worker",
    "parse_attestation_snapshot",
    "parse_task",
    "share",
    "short_command",
    "subtree",
]

ATTESTATION_MARK = "worker-attestation"
PAIRED_WORKER_MARK = "/forge-ci-paired-worker-"


@dataclass(frozen=True, slots=True)
class SnapshotLimits:
    max_safe_int: int = (1 << 53) - 1
    max_slot_limit: int = 1024  # soldr caps a paired worker's warm slots here
    max_command_chars: int = 160
    max_recent_tail_lines: int = 24
    max_recent_attestations: int = 6
    max_bytes: int = 2 * 1024 * 1024


SNAPSHOT_LIMITS = SnapshotLimits()

ATTESTATION_SNAPSHOT_MAX_AGE_S = 120.0
ATTESTATION_IDLE_METADATA_MAX_AGE_S = 86_400.0
ATTESTATION_FUTURE_SKEW_S = 30.0
NEW_PROCESS_GRACE_S = 0.5


@dataclass(frozen=True, slots=True)
class DeliveryLimits:
    min_session_match_len: int = 8
    max_outbox_pending: int = 65536
    max_worker_version_len: int = 64
    max_stats_origin_len: int = 128
    max_error_len: int = 200
    max_exit_code: int = 255


DELIVERY_LIMITS = DeliveryLimits()


@dataclass(frozen=True, slots=True)
class GateProcess:
    min_stat_rest_fields: int = 20
    min_argv: int = 3


GATE_PROCESS = GateProcess()


CRATE_FLAG = re.compile(r"(?:^|\s)(?:-p|--package)[ =]([A-Za-z0-9_.-]{1,64})")
RUSTC_CRATE_FLAG = re.compile(r"(?:^|\s)--crate-name[ =]([A-Za-z0-9_.-]{1,64})")
SAFE_TARGET = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
SAFE_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SAFE_BRANCH = re.compile(r"^[A-Za-z0-9_./:+@-]{1,128}$")

AttestationAction = NewType("AttestationAction", str)
DEFAULT_ATTESTATION_ACTION = AttestationAction("attestation")
REMOTE_GATE_ACTION = AttestationAction("remote-gate")


@dataclass(frozen=True, slots=True)
class TaskKey:
    """Stable kernel process identity (pid + start_time ticks)."""

    pid: int
    start: int


@dataclass(frozen=True, slots=True)
class Task:
    """One process from ``/proc/<pid>/stat``."""

    pid: int
    ppid: int
    comm: str
    ticks: int  # utime + stime
    start: int  # clock ticks after boot


def parse_task(pid: int, stat: str) -> Task | None:
    """Parse ``/proc/<pid>/stat``; ``comm`` may contain spaces and parentheses."""
    left, right = stat.find("("), stat.rfind(")")
    if left < 0 or right < left:
        return None
    rest = stat[right + 2 :].split()
    if len(rest) < GATE_PROCESS.min_stat_rest_fields:  # starttime is field 22
        return None
    try:
        return Task(
            pid,
            int(rest[1]),
            stat[left + 1 : right],
            int(rest[11]) + int(rest[12]),
            int(rest[19]),
        )
    except ValueError:
        return None


def is_attestation_server(argv: list[str]) -> bool:
    """A paired worker's ``soldr remote serve`` (the attestation entry point)."""
    return (
        bool(argv)
        and "remote" in argv
        and "serve" in argv
        and (
            ATTESTATION_MARK in argv[0]
            or PAIRED_WORKER_MARK in argv[0]
            or "--forge-key-file" in argv
        )
    )


def is_remote_gate_worker(argv: list[str]) -> bool:
    """A Dell remote-gate Python worker executing under ``/var/lib/soldr-dist/state/gates``."""
    if len(argv) < GATE_PROCESS.min_argv:
        return False
    exe = argv[0].rsplit("/", 1)[-1]
    if not exe.startswith("python"):
        return False
    return any(REMOTE_GATE_MARK in arg and arg.endswith("/worker.py") for arg in argv[1:3])


def short_command(argv: list[str]) -> str:
    """``/long/path/soldr cargo clippy -p clud`` -> ``soldr cargo clippy -p clud``."""
    if not argv:
        return ""
    parts = [argv[0].rsplit("/", 1)[-1], *argv[1:]]
    text = " ".join(parts)
    return (
        text
        if len(text) <= SNAPSHOT_LIMITS.max_command_chars
        else text[: SNAPSHOT_LIMITS.max_command_chars - 1] + "\u2026"
    )


def subtree(task: Task, children: dict[int, list[Task]]) -> list[Task]:
    out: list[Task] = []
    stack = [task]
    while stack:
        node = stack.pop()
        out.append(node)
        stack.extend(children.get(node.pid, []))
    return out


def share(ticks: int, span: int) -> float:
    """Ticks as a percent of host-wide CPU time over ``span`` ticks."""
    return round(min(100.0, 100.0 * ticks / span), 2) if span > 0 else 0.0


class AttestationOutputLineWire(TypedDict):
    stream: str
    text: str
    t_ms: NotRequired[int]


class AttestationTimingsWire(TypedDict, total=False):
    lock_ms: int
    preparation_ms: int
    command_ms: int
    postprocessing_ms: int
    worker_ms: int
    publication_ms: int


class AttestationPipelineHealthWire(TypedDict, total=False):
    worker_version: str
    stats_configured: bool
    stats_origin: str
    outbox_pending: int
    last_delivery_ok_at: float
    last_delivery_error: str


class AttestationArtifactMetaWire(TypedDict, total=False):
    repo: str
    branch: str
    commit: str
    slot: int


class ActiveAttestationWire(TypedDict):
    command: str
    crate: str | None
    elapsed_s: float
    cpu_pct: float
    repo: NotRequired[str]
    branch: NotRequired[str]
    commit: NotRequired[str]
    slot: NotRequired[int]
    session: NotRequired[str]
    kind: NotRequired[str]
    action: NotRequired[str]
    target: NotRequired[str]
    stage: NotRequired[str]
    stage_elapsed_s: NotRequired[float]
    started_at: NotRequired[float]
    timings: NotRequired[AttestationTimingsWire]
    output_lines_total: NotRequired[int]
    output_truncated: NotRequired[bool]
    output_tail: NotRequired[list[AttestationOutputLineWire]]


class RecentAttestationWire(TypedDict):
    session: str
    kind: str
    action: str
    crate: str | None
    target: str | None
    repo: NotRequired[str]
    branch: NotRequired[str]
    commit: NotRequired[str]
    slot: NotRequired[int]
    exit_code: int
    started_at: float
    finished_at: float
    output_lines_total: int
    output_truncated: bool
    output_tail: list[AttestationOutputLineWire]
    timings: NotRequired[AttestationTimingsWire]


class AttestationReportWire(TypedDict):
    running: int
    cpu_pct: float
    requests: list[ActiveAttestationWire]
    observed_at: float
    pipeline: NotRequired[AttestationPipelineHealthWire]
    slots: NotRequired[int]
    recent: NotRequired[list[RecentAttestationWire]]


@dataclass(frozen=True, slots=True)
class AttestationOutputLineRecord:
    stream: OutputStream
    text: str
    t_ms: int | None = None

    def to_wire(self) -> AttestationOutputLineWire:
        out: AttestationOutputLineWire = {"stream": self.stream.value, "text": self.text}
        if self.t_ms is not None:
            out["t_ms"] = self.t_ms
        return out


@dataclass(frozen=True, slots=True)
class AttestationTimingsRecord:
    lock_ms: int | None = None
    preparation_ms: int | None = None
    command_ms: int | None = None
    postprocessing_ms: int | None = None
    worker_ms: int | None = None
    publication_ms: int | None = None

    def to_wire(self) -> AttestationTimingsWire:
        out: AttestationTimingsWire = {}
        if self.lock_ms is not None:
            out["lock_ms"] = self.lock_ms
        if self.preparation_ms is not None:
            out["preparation_ms"] = self.preparation_ms
        if self.command_ms is not None:
            out["command_ms"] = self.command_ms
        if self.postprocessing_ms is not None:
            out["postprocessing_ms"] = self.postprocessing_ms
        if self.worker_ms is not None:
            out["worker_ms"] = self.worker_ms
        if self.publication_ms is not None:
            out["publication_ms"] = self.publication_ms
        return out


@dataclass(frozen=True, slots=True)
class AttestationPipelineHealthRecord:
    worker_version: str | None = None
    stats_configured: bool | None = None
    stats_origin: str | None = None
    outbox_pending: int | None = None
    last_delivery_ok_at: float | None = None
    last_delivery_error: str | None = None

    def to_wire(self) -> AttestationPipelineHealthWire:
        out: AttestationPipelineHealthWire = {}
        if self.worker_version is not None:
            out["worker_version"] = self.worker_version
        if self.stats_configured is not None:
            out["stats_configured"] = self.stats_configured
        if self.stats_origin is not None:
            out["stats_origin"] = self.stats_origin
        if self.outbox_pending is not None:
            out["outbox_pending"] = self.outbox_pending
        if self.last_delivery_ok_at is not None:
            out["last_delivery_ok_at"] = self.last_delivery_ok_at
        if self.last_delivery_error is not None:
            out["last_delivery_error"] = self.last_delivery_error
        return out


@dataclass(frozen=True, slots=True)
class AttestationArtifactMeta:
    repo: str | None = None
    branch: str | None = None
    commit: str | None = None
    slot: int | None = None

    def optional_wire(self) -> AttestationArtifactMetaWire:
        out: AttestationArtifactMetaWire = {}
        if self.repo is not None:
            out["repo"] = self.repo
        if self.branch is not None:
            out["branch"] = self.branch
        if self.commit is not None:
            out["commit"] = self.commit
        if self.slot is not None:
            out["slot"] = self.slot
        return out


@dataclass(frozen=True, slots=True)
class ActiveAttestationRecord:
    command: str
    crate: str | None
    elapsed_s: float
    cpu_pct: float
    session: str | None = None
    kind: RequestKind | None = None
    action: AttestationAction | None = None
    meta: AttestationArtifactMeta = field(default_factory=AttestationArtifactMeta)
    target: str | None = None
    stage: AttestationStage | None = None
    stage_elapsed_s: float | None = None
    started_at: float | None = None
    timings: AttestationTimingsRecord | None = None
    output_lines_total: int | None = None
    output_truncated: bool | None = None
    output_tail: tuple[AttestationOutputLineRecord, ...] = ()

    def _add_identity_fields(self, out: ActiveAttestationWire) -> None:
        if self.meta.repo is not None:
            out["repo"] = self.meta.repo
        if self.meta.branch is not None:
            out["branch"] = self.meta.branch
        if self.meta.commit is not None:
            out["commit"] = self.meta.commit
        if self.meta.slot is not None:
            out["slot"] = self.meta.slot
        if self.session is not None:
            out["session"] = self.session
        if self.action is not None:
            out["action"] = self.action
        if self.target is not None:
            out["target"] = self.target

    def _add_runtime_fields(self, out: ActiveAttestationWire) -> None:
        if self.stage_elapsed_s is not None:
            out["stage_elapsed_s"] = self.stage_elapsed_s
        if self.started_at is not None:
            out["started_at"] = self.started_at
        if self.timings is not None:
            out["timings"] = self.timings.to_wire()
        if self.output_lines_total is not None:
            out["output_lines_total"] = self.output_lines_total
        if self.output_truncated is not None:
            out["output_truncated"] = self.output_truncated
        if self.output_tail:
            out["output_tail"] = [line.to_wire() for line in self.output_tail]

    def to_wire(self) -> ActiveAttestationWire:
        out: ActiveAttestationWire = {
            "command": self.command,
            "crate": self.crate,
            "elapsed_s": self.elapsed_s,
            "cpu_pct": self.cpu_pct,
        }
        if self.kind is not None:
            out["kind"] = self.kind.value
        if self.stage is not None:
            out["stage"] = self.stage.value
        self._add_identity_fields(out)
        self._add_runtime_fields(out)
        return out


@dataclass(frozen=True, slots=True)
class RecentAttestationRecord:
    session: str
    kind: RequestKind
    action: AttestationAction
    crate: str | None
    target: str | None
    meta: AttestationArtifactMeta
    exit_code: int
    started_at: float
    finished_at: float
    output_lines_total: int
    output_truncated: bool
    output_tail: tuple[AttestationOutputLineRecord, ...]
    timings: AttestationTimingsRecord | None = None

    def to_wire(self) -> RecentAttestationWire:
        out: RecentAttestationWire = {
            "session": self.session,
            "kind": self.kind.value,
            "action": self.action,
            "crate": self.crate,
            "target": self.target,
            "exit_code": self.exit_code,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "output_lines_total": self.output_lines_total,
            "output_truncated": self.output_truncated,
            "output_tail": [line.to_wire() for line in self.output_tail],
        }
        if self.meta.repo is not None:
            out["repo"] = self.meta.repo
        if self.meta.branch is not None:
            out["branch"] = self.meta.branch
        if self.meta.commit is not None:
            out["commit"] = self.meta.commit
        if self.meta.slot is not None:
            out["slot"] = self.meta.slot
        if self.timings is not None:
            out["timings"] = self.timings.to_wire()
        return out


@dataclass(frozen=True, slots=True)
class AttestationReport:
    running: int
    cpu_pct: float
    requests: tuple[ActiveAttestationRecord, ...]
    observed_at: float
    pipeline: AttestationPipelineHealthRecord | None = None
    slots: int | None = None
    recent: tuple[RecentAttestationRecord, ...] = ()

    def to_wire(self) -> AttestationReportWire:
        out: AttestationReportWire = {
            "running": self.running,
            "cpu_pct": self.cpu_pct,
            "requests": [req.to_wire() for req in self.requests],
            "observed_at": self.observed_at,
        }
        if self.pipeline is not None:
            out["pipeline"] = self.pipeline.to_wire()
        if self.slots is not None:
            out["slots"] = self.slots
        if self.recent:
            out["recent"] = [item.to_wire() for item in self.recent]
        return out


@dataclass(frozen=True, slots=True)
class ParsedAttestationSnapshot:
    """Typed on-disk paired-worker or remote-gates JSON snapshot."""

    observed_unix_ms: int
    active: tuple[ActiveAttestationRecord, ...]
    recent: tuple[RecentAttestationRecord, ...]
    pipeline: AttestationPipelineHealthRecord | None = None
    slot_limit: int | None = None


def _parse_tail(raw: object, limit: int) -> tuple[AttestationOutputLineRecord, ...]:
    if not isinstance(raw, list):
        return ()
    lines: list[AttestationOutputLineRecord] = []
    for item in cast("list[object]", raw)[-limit:]:
        if not isinstance(item, dict):
            continue
        fields = cast("Mapping[str, object]", item)
        stream = parse_enum(OutputStream, fields.get("stream"))
        text = fields.get("text")
        if stream is None or not isinstance(text, str):
            continue
        clean = scrub_output_text(text)
        if not clean:
            continue
        lines.append(
            AttestationOutputLineRecord(
                stream=stream,
                text=clean,
                t_ms=nonneg_int(fields.get("t_ms")),
            )
        )
    return tuple(lines)


def _parse_timings(raw: object) -> AttestationTimingsRecord | None:
    if not isinstance(raw, dict):
        return None
    fields = cast("Mapping[str, object]", raw)
    record = AttestationTimingsRecord(
        lock_ms=nonneg_int(fields.get("lock_ms")),
        preparation_ms=nonneg_int(fields.get("preparation_ms")),
        command_ms=nonneg_int(fields.get("command_ms")),
        postprocessing_ms=nonneg_int(fields.get("postprocessing_ms")),
        worker_ms=nonneg_int(fields.get("worker_ms")),
        publication_ms=nonneg_int(fields.get("publication_ms")),
    )
    return record if record.to_wire() else None


def _parse_pipeline_health(
    snapshot: Mapping[str, object],
) -> AttestationPipelineHealthRecord | None:
    raw = snapshot.get("pipeline")
    if not isinstance(raw, dict):
        return None
    fields = cast("Mapping[str, object]", raw)
    version_raw = snapshot.get("worker_version")
    version = (
        version_raw
        if isinstance(version_raw, str)
        and 0 < len(version_raw) <= DELIVERY_LIMITS.max_worker_version_len
        else None
    )
    configured_raw = fields.get("stats_configured")
    stats_configured = configured_raw if isinstance(configured_raw, bool) else None
    origin_raw = fields.get("stats_origin")
    stats_origin = (
        origin_raw
        if isinstance(origin_raw, str)
        and 0 < len(origin_raw) <= DELIVERY_LIMITS.max_stats_origin_len
        else None
    )
    pending = nonneg_int(fields.get("outbox_pending"), DELIVERY_LIMITS.max_outbox_pending)
    ok_ms = nonneg_int(fields.get("last_delivery_ok_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
    ok_at = round(ok_ms / 1000.0, 3) if ok_ms is not None and ok_ms > 0 else None
    err_raw = fields.get("last_delivery_error")
    err = (
        scrub_output_text(err_raw)[: DELIVERY_LIMITS.max_error_len]
        if isinstance(err_raw, str) and err_raw.strip()
        else None
    )
    record = AttestationPipelineHealthRecord(
        worker_version=version,
        stats_configured=stats_configured,
        stats_origin=stats_origin,
        outbox_pending=pending,
        last_delivery_ok_at=ok_at,
        last_delivery_error=err,
    )
    return record if record.to_wire() else None


def _parse_slot_limit(snapshot: Mapping[str, object] | None) -> int | None:
    """The warm-slot limit a live paired worker published; never derived on this side."""
    if snapshot is None:
        return None
    return nonneg_int(snapshot.get("slot_limit"), SNAPSHOT_LIMITS.max_slot_limit) or None


def _parse_artifact_meta(fields: Mapping[str, object]) -> AttestationArtifactMeta:
    repo_raw = fields.get("repo")
    repo = repo_raw if isinstance(repo_raw, str) and SAFE_REPO.fullmatch(repo_raw) else None
    branch_raw = fields.get("branch")
    branch = (
        branch_raw if isinstance(branch_raw, str) and SAFE_BRANCH.fullmatch(branch_raw) else None
    )
    commit_raw = fields.get("commit")
    commit = (
        commit_raw if isinstance(commit_raw, str) and SAFE_COMMIT.fullmatch(commit_raw) else None
    )
    slot = nonneg_int(fields.get("slot"), SNAPSHOT_LIMITS.max_slot_limit)
    return AttestationArtifactMeta(repo=repo, branch=branch, commit=commit, slot=slot)


def _parse_one_active(
    fields: Mapping[str, object], now: float, default_kind: RequestKind
) -> ActiveAttestationRecord | None:
    session = fields.get("session")
    if not isinstance(session, str) or not SAFE_IDENT.fullmatch(session):
        return None
    action_raw = fields.get("action")
    action = (
        AttestationAction(action_raw)
        if isinstance(action_raw, str) and SAFE_SHORT.fullmatch(action_raw)
        else DEFAULT_ATTESTATION_ACTION
    )
    crate_raw = fields.get("crate_name", fields.get("crate"))
    crate = crate_raw if isinstance(crate_raw, str) and SAFE_SHORT.fullmatch(crate_raw) else None
    target_raw = fields.get("target")
    target = (
        target_raw if isinstance(target_raw, str) and SAFE_TARGET.fullmatch(target_raw) else None
    )
    started_ms = nonneg_int(fields.get("started_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
    started_at = round(started_ms / 1000.0, 3) if started_ms else None
    elapsed_s = round(max(0.0, now - started_at), 1) if started_at else 0.0
    stage = parse_enum(AttestationStage, fields.get("stage"))
    stage_ms = nonneg_int(fields.get("stage_started_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
    cmd_raw = fields.get("command")
    command = (
        scrub_output_text(cmd_raw)[: SNAPSHOT_LIMITS.max_command_chars]
        if isinstance(cmd_raw, str) and cmd_raw.strip()
        else f"soldr {action}" + (f" -p {crate}" if crate else "")
    )
    truncated_raw = fields.get("output_truncated")
    return ActiveAttestationRecord(
        command=command,
        crate=crate,
        elapsed_s=elapsed_s,
        cpu_pct=0.0,
        session=session,
        kind=default_kind,
        action=action,
        meta=_parse_artifact_meta(fields),
        target=target,
        stage=stage,
        stage_elapsed_s=round(max(0.0, now - stage_ms / 1000.0), 1) if stage_ms else None,
        started_at=started_at,
        timings=_parse_timings(fields),
        output_lines_total=nonneg_int(
            fields.get("output_lines_total"), SNAPSHOT_LIMITS.max_safe_int
        ),
        output_truncated=truncated_raw if isinstance(truncated_raw, bool) else None,
        output_tail=_parse_tail(fields.get("output_tail"), GATE_LIMITS.max_active_tail_lines),
    )


def _parse_snapshot_active(
    snapshot: Mapping[str, object], now: float, default_kind: RequestKind
) -> list[ActiveAttestationRecord]:
    raw_active = snapshot.get("active")
    if not isinstance(raw_active, list):
        return []
    out: list[ActiveAttestationRecord] = []
    for item in cast("list[object]", raw_active)[: GATE_LIMITS.max_requests]:
        if isinstance(item, dict):
            parsed = _parse_one_active(cast("Mapping[str, object]", item), now, default_kind)
            if parsed is not None:
                out.append(parsed)
    return out


def _parse_snapshot_recent(
    snapshot: Mapping[str, object], default_kind: RequestKind
) -> list[RecentAttestationRecord]:
    raw_recent = snapshot.get("recent")
    if not isinstance(raw_recent, list):
        return []
    out: list[RecentAttestationRecord] = []
    for item in cast("list[object]", raw_recent)[: SNAPSHOT_LIMITS.max_recent_attestations]:
        if not isinstance(item, dict):
            continue
        fields = cast("Mapping[str, object]", item)
        session = fields.get("session")
        action_raw = fields.get("action")
        exit_code = fields.get("exit_code")
        started_ms = nonneg_int(fields.get("started_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
        finished_ms = nonneg_int(fields.get("finished_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
        if (
            not isinstance(session, str)
            or not SAFE_IDENT.fullmatch(session)
            or not isinstance(action_raw, str)
            or not SAFE_SHORT.fullmatch(action_raw)
            or type(exit_code) is not int
            or not -DELIVERY_LIMITS.max_exit_code <= exit_code <= DELIVERY_LIMITS.max_exit_code
            or not started_ms
            or not finished_ms
        ):
            continue
        crate_raw = fields.get("crate_name", fields.get("crate"))
        crate = (
            crate_raw if isinstance(crate_raw, str) and SAFE_SHORT.fullmatch(crate_raw) else None
        )
        target_raw = fields.get("target")
        target = (
            target_raw
            if isinstance(target_raw, str) and SAFE_TARGET.fullmatch(target_raw)
            else None
        )
        out.append(
            RecentAttestationRecord(
                session=session,
                kind=default_kind,
                action=AttestationAction(action_raw),
                crate=crate,
                target=target,
                meta=_parse_artifact_meta(fields),
                exit_code=exit_code,
                started_at=round(started_ms / 1000.0, 3),
                finished_at=round(finished_ms / 1000.0, 3),
                output_lines_total=nonneg_int(
                    fields.get("output_lines_total"), SNAPSHOT_LIMITS.max_safe_int
                )
                or 0,
                output_truncated=fields.get("output_truncated") is True,
                output_tail=_parse_tail(
                    fields.get("output_tail"), SNAPSHOT_LIMITS.max_recent_tail_lines
                ),
                timings=_parse_timings(fields.get("timing")),
            )
        )
    return out


def parse_attestation_snapshot(
    path: Path,
    now: float,
    default_kind: RequestKind,
    *,
    max_age_s: float = ATTESTATION_SNAPSHOT_MAX_AGE_S,
) -> ParsedAttestationSnapshot | None:
    """Read and validate an on-disk attestation snapshot JSON file."""
    text = read_bounded_text(path, SNAPSHOT_LIMITS.max_bytes)
    if text is None:
        return None
    try:
        raw = cast("object", json.loads(text))
    except ValueError:
        return None
    if not isinstance(raw, dict):
        return None
    snapshot = cast("Mapping[str, object]", raw)
    observed_ms = nonneg_int(snapshot.get("observed_unix_ms"), SNAPSHOT_LIMITS.max_safe_int)
    if observed_ms is None:
        return None
    age_s = now - observed_ms / 1000.0
    if age_s < -ATTESTATION_FUTURE_SKEW_S or age_s > max_age_s:
        return None
    return ParsedAttestationSnapshot(
        observed_unix_ms=observed_ms,
        active=tuple(_parse_snapshot_active(snapshot, now, default_kind)),
        recent=tuple(_parse_snapshot_recent(snapshot, default_kind)),
        pipeline=_parse_pipeline_health(snapshot),
        slot_limit=_parse_slot_limit(snapshot),
    )


@dataclass(frozen=True, slots=True)
class DaemonCpuSample:
    """Daemon and broker process sets discovered during one attestation scan."""

    paired_pids: frozenset[int]
    gate_pids: frozenset[int]

    @property
    def all_pids(self) -> frozenset[int]:
        return self.paired_pids | self.gate_pids


@dataclass(frozen=True, slots=True)
class PairedProcCollection:
    """Direct paired-worker requests plus broker/daemon plumbing subtrees."""

    requests: tuple[ActiveAttestationRecord, ...]
    direct_request_pids: frozenset[int]
    broker_pids: frozenset[int]


def _is_paired_argv(argv: list[str]) -> bool:
    return any(PAIRED_WORKER_MARK in arg or ATTESTATION_MARK in arg for arg in argv)


def _is_gate_argv(argv: list[str]) -> bool:
    return any(REMOTE_GATE_MARK in arg for arg in argv)


def _normalize_crate_name(name: str) -> str:
    return name.replace("-", "_").lower()


def _flag_value_from_argv(argv: list[str], flags: tuple[str, ...]) -> str | None:
    for idx, arg in enumerate(argv):
        if arg in flags:
            if idx + 1 < len(argv):
                candidate = argv[idx + 1]
                if SAFE_SHORT.fullmatch(candidate):
                    return candidate
            continue
        for flag in flags:
            prefix = f"{flag}="
            if arg.startswith(prefix):
                candidate = arg[len(prefix) :]
                if SAFE_SHORT.fullmatch(candidate):
                    return candidate
    return None


def _crate_from_argv(argv: list[str]) -> str | None:
    rustc_crate = _flag_value_from_argv(argv, ("--crate-name",))
    if rustc_crate is not None:
        return rustc_crate
    return _flag_value_from_argv(argv, ("-p", "--package"))


def _match_request_index(argv: list[str], requests: list[ActiveAttestationRecord]) -> int | None:
    """Match a daemon compile process back to a unique active request by session or crate."""
    session_matches: list[int] = []
    for idx, req in enumerate(requests):
        if (
            req.session is not None
            and len(req.session) >= DELIVERY_LIMITS.min_session_match_len
            and any(req.session in arg for arg in argv)
        ):
            session_matches.append(idx)
    if len(session_matches) == 1:
        return session_matches[0]

    crate = _crate_from_argv(argv)
    if crate is not None:
        norm = _normalize_crate_name(crate)
        crate_matches = [
            idx
            for idx, req in enumerate(requests)
            if req.crate is not None and _normalize_crate_name(req.crate) == norm
        ]
        if len(crate_matches) == 1:
            return crate_matches[0]
    return None


@final
class AttestationScanner:
    """Find paired-worker and remote-gate attestation requests in the host process tree.

    Needs the host PID namespace (``docker run --pid host``). A paired-worker
    request is a live direct child of a paired ``soldr remote serve``; its CPU
    is its whole subtree. Compiles the shared soldr-daemon runs for a paired
    worker count toward the attestation total and are attributed back to active
    paired requests. When live snapshot files are mounted under
    ``snapshot_dir``, they enrich active requests with exact session IDs,
    pipeline stages, outbox health, recent completions, and scrubbed
    stdout/stderr tails.
    """

    def __init__(self, root: Path, hz: int = 100, snapshot_dir: Path | None = None) -> None:
        self.root = root
        self.hz = hz
        self.snapshot_dir = snapshot_dir
        self.prev: dict[TaskKey, int] = {}
        self.prev_uptime_s: float | None = None

    def argv(self, pid: int) -> list[str]:
        try:
            raw = (self.root / str(pid) / "cmdline").read_bytes()
        except OSError:
            return []
        return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]

    def tasks(self) -> dict[int, Task]:
        tasks: dict[int, Task] = {}
        try:
            entries = [e for e in self.root.iterdir() if e.name.isdigit()]
        except OSError:
            return tasks
        for entry in entries:
            try:
                stat = (entry / "stat").read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            task = parse_task(int(entry.name), stat)
            if task is not None:
                tasks[task.pid] = task
        return tasks

    def delta(self, task: Task) -> int:
        """CPU ticks since the previous scan; newly spawned processes count their own ticks."""
        old = self.prev.get(TaskKey(task.pid, task.start))
        if old is not None:
            return max(0, task.ticks - old)
        if (
            self.prev_uptime_s is not None
            and task.start / self.hz >= self.prev_uptime_s - NEW_PROCESS_GRACE_S
        ):
            return max(0, task.ticks)
        return 0

    def request(
        self, top: Task, tree: list[Task], uptime_s: float, span: int
    ) -> ActiveAttestationRecord:
        argv = self.argv(top.pid)
        command = short_command(argv)
        crate = _flag_value_from_argv(argv, ("-p", "--package"))
        return ActiveAttestationRecord(
            command=command,
            crate=crate,
            elapsed_s=round(max(0.0, uptime_s - top.start / self.hz), 1),
            cpu_pct=share(sum(self.delta(t) for t in tree), span),
        )

    def _collect_daemon_cpu(
        self,
        tasks: dict[int, Task],
        children: dict[int, list[Task]],
        server_pids: frozenset[int] | None = None,
        broker_pids: frozenset[int] | None = None,
    ) -> DaemonCpuSample:
        """Identify soldr-daemon and broker processes executing paired-worker or gate compiles."""
        known_servers = server_pids or frozenset()
        known_brokers = broker_pids or frozenset()
        paired_pids: set[int] = set(known_brokers)
        gate_pids: set[int] = set()
        paired_ancestors = known_servers | known_brokers
        for daemon in (t for t in tasks.values() if t.comm.startswith("soldr-daemon")):
            daemon_tree = subtree(daemon, children)
            daemon_argv = self.argv(daemon.pid)
            if (
                daemon.pid in known_brokers
                or daemon.ppid in paired_ancestors
                or _is_paired_argv(daemon_argv)
            ):
                paired_pids.update(t.pid for t in daemon_tree)
                continue
            if _is_gate_argv(daemon_argv):
                gate_pids.update(t.pid for t in daemon_tree)
                continue
            matched_paired = False
            matched_gate = False
            for task in daemon_tree[1:]:
                task_argv = self.argv(task.pid)
                if _is_paired_argv(task_argv):
                    matched_paired = True
                    paired_pids.update(t.pid for t in subtree(task, children))
                elif _is_gate_argv(task_argv):
                    matched_gate = True
                    gate_pids.update(t.pid for t in subtree(task, children))
            if matched_paired:
                paired_pids.add(daemon.pid)
            elif matched_gate:
                gate_pids.add(daemon.pid)
        return DaemonCpuSample(
            paired_pids=frozenset(paired_pids),
            gate_pids=frozenset(gate_pids),
        )

    def daemon_compiles(self, tasks: dict[int, Task], children: dict[int, list[Task]]) -> set[int]:
        """Processes under a soldr-daemon (and the daemon itself) for a paired worker or gate."""
        return set(self._collect_daemon_cpu(tasks, children).all_pids)

    def _fresh_snapshot(
        self,
        name: str,
        now: float,
        default_kind: RequestKind,
        *,
        max_age_s: float = ATTESTATION_SNAPSHOT_MAX_AGE_S,
    ) -> ParsedAttestationSnapshot | None:
        if self.snapshot_dir is None:
            return None
        return parse_attestation_snapshot(
            self.snapshot_dir / name, now, default_kind, max_age_s=max_age_s
        )

    def _collect_proc_paired(
        self,
        servers: list[Task],
        children: dict[int, list[Task]],
        counted: set[int],
        uptime_s: float,
        cpu_span: int,
    ) -> PairedProcCollection:
        requests: list[ActiveAttestationRecord] = []
        direct_pids: set[int] = set()
        broker_pids: set[int] = set()
        for server in servers:
            for top in children.get(server.pid, []):
                # Broker and daemon children are plumbing, not direct requests, but their
                # subtrees execute the actual compiler work and must be accounted for.
                if top.comm.startswith(("soldr-broker", "soldr-daemon")):
                    tree = subtree(top, children)
                    pids = {t.pid for t in tree}
                    counted.update(pids)
                    broker_pids.update(pids)
                    continue
                if not self.argv(top.pid):
                    continue
                tree = subtree(top, children)
                pids = {t.pid for t in tree}
                counted.update(pids)
                direct_pids.update(pids)
                requests.append(self.request(top, tree, uptime_s, cpu_span))
        return PairedProcCollection(
            requests=tuple(requests),
            direct_request_pids=frozenset(direct_pids),
            broker_pids=frozenset(broker_pids),
        )

    def _collect_proc_gates(
        self,
        gates: list[Task],
        children: dict[int, list[Task]],
        counted: set[int],
        uptime_s: float,
        cpu_span: int,
    ) -> list[ActiveAttestationRecord]:
        requests: list[ActiveAttestationRecord] = []
        for gate in gates:
            tree = subtree(gate, children)
            counted.update(t.pid for t in tree)
            argv = self.argv(gate.pid)
            label = parse_gate_label_from_argv(argv)
            requests.append(
                ActiveAttestationRecord(
                    command=short_command(argv),
                    crate=label.crate_name,
                    elapsed_s=round(max(0.0, uptime_s - gate.start / self.hz), 1),
                    cpu_pct=share(sum(self.delta(t) for t in tree), cpu_span),
                    session=label.session,
                    kind=RequestKind.GATE,
                    action=REMOTE_GATE_ACTION,
                    meta=AttestationArtifactMeta(commit=label.commit),
                )
            )
        return requests

    def _attribute_daemon_cpu(
        self,
        daemon_pids: frozenset[int],
        tasks: dict[int, Task],
        requests: list[ActiveAttestationRecord],
        cpu_span: int,
    ) -> list[ActiveAttestationRecord]:
        if not requests or not daemon_pids or cpu_span <= 0:
            return requests
        per_request_ticks = [0.0] * len(requests)
        unmatched_ticks = 0
        for pid in daemon_pids:
            task = tasks.get(pid)
            if task is None:
                continue
            ticks = self.delta(task)
            if ticks <= 0:
                continue
            idx = _match_request_index(self.argv(pid), requests)
            if idx is not None:
                per_request_ticks[idx] += ticks
            else:
                unmatched_ticks += ticks
        if unmatched_ticks > 0:
            even_share = unmatched_ticks / len(requests)
            for idx in range(len(requests)):
                per_request_ticks[idx] += even_share
        updated: list[ActiveAttestationRecord] = []
        for req, extra_ticks in zip(requests, per_request_ticks, strict=True):
            if extra_ticks <= 0.0:
                updated.append(req)
                continue
            extra_pct = 100.0 * extra_ticks / cpu_span
            updated.append(replace(req, cpu_pct=round(min(100.0, req.cpu_pct + extra_pct), 2)))
        return updated

    def scan(self, cpu_span: int, uptime_s: float, now: float) -> AttestationReportWire | None:
        """Snapshot, or ``None`` when this host runs no attestation worker or gate.

        ``cpu_span`` is the host-wide CPU tick delta since the previous scan,
        so CPU percentages share the scale of ``cpu_pct``.
        """
        tasks = self.tasks()
        children: dict[int, list[Task]] = {}
        for task in tasks.values():
            children.setdefault(task.ppid, []).append(task)
        servers = [
            t
            for t in tasks.values()
            if t.comm.startswith("soldr") and is_attestation_server(self.argv(t.pid))
        ]
        gates = [t for t in tasks.values() if is_remote_gate_worker(self.argv(t.pid))]
        paired_snap = self._fresh_snapshot("paired-worker.json", now, RequestKind.PAIRED)
        gate_snap = self._fresh_snapshot("remote-gates.json", now, RequestKind.GATE)
        if not servers and not gates and paired_snap is None and gate_snap is None:
            self.prev = {}
            self.prev_uptime_s = None
            return None

        server_pids = frozenset(s.pid for s in servers)
        counted = set(server_pids)
        paired_proc = self._collect_proc_paired(servers, children, counted, uptime_s, cpu_span)
        daemon_cpu = self._collect_daemon_cpu(tasks, children, server_pids, paired_proc.broker_pids)
        counted.update(daemon_cpu.all_pids)
        proc_gates = self._collect_proc_gates(gates, children, counted, uptime_s, cpu_span)
        gate_direct_pids = frozenset(t.pid for g in gates for t in subtree(g, children))

        paired_requests = self._attribute_daemon_cpu(
            daemon_cpu.paired_pids - paired_proc.direct_request_pids,
            tasks,
            _merge_requests(list(paired_proc.requests), paired_snap, RequestKind.PAIRED),
            cpu_span,
        )
        gate_requests = self._attribute_daemon_cpu(
            daemon_cpu.gate_pids - gate_direct_pids,
            tasks,
            _merge_requests(proc_gates, gate_snap, RequestKind.GATE),
            cpu_span,
        )
        requests = [*paired_requests, *gate_requests]

        total = sum(self.delta(tasks[pid]) for pid in counted if pid in tasks)
        self.prev = {TaskKey(t.pid, t.start): t.ticks for t in tasks.values()}
        self.prev_uptime_s = uptime_s
        requests.sort(key=lambda r: r.elapsed_s, reverse=True)
        paired_meta_snap = (
            paired_snap
            if paired_snap is not None
            else (
                self._fresh_snapshot(
                    "paired-worker.json",
                    now,
                    RequestKind.PAIRED,
                    max_age_s=ATTESTATION_IDLE_METADATA_MAX_AGE_S,
                )
                if servers
                else None
            )
        )
        report = AttestationReport(
            running=len(requests),
            cpu_pct=share(total, cpu_span),
            requests=tuple(requests[: GATE_LIMITS.max_requests]),
            observed_at=now,
            pipeline=paired_meta_snap.pipeline if paired_meta_snap is not None else None,
            slots=paired_snap.slot_limit if paired_snap is not None else None,
            recent=tuple(_collect_recent_snapshots(paired_meta_snap, gate_snap)),
        )
        return report.to_wire()


def _collect_recent_snapshots(
    paired_snap: ParsedAttestationSnapshot | None,
    gate_snap: ParsedAttestationSnapshot | None,
) -> list[RecentAttestationRecord]:
    recent: list[RecentAttestationRecord] = []
    if paired_snap is not None:
        recent.extend(paired_snap.recent)
    if gate_snap is not None:
        recent.extend(gate_snap.recent)
    recent.sort(key=lambda item: item.finished_at, reverse=True)
    return recent[: SNAPSHOT_LIMITS.max_recent_attestations]


def _merge_requests(
    proc_requests: list[ActiveAttestationRecord],
    snapshot: ParsedAttestationSnapshot | None,
    kind: RequestKind,
) -> list[ActiveAttestationRecord]:
    """Combine live snapshot metadata with /proc CPU accounting."""
    if snapshot is None or not snapshot.active:
        return list(proc_requests)
    snap_requests = list(snapshot.active)
    if len(proc_requests) == 1 and len(snap_requests) == 1:
        first = snap_requests[0]
        command = (
            proc_requests[0].command
            if not first.command or first.command == f"soldr {first.action or ''}"
            else first.command
        )
        return [replace(first, cpu_pct=proc_requests[0].cpu_pct, command=command)]
    by_session = {req.session: req for req in proc_requests if req.session is not None}
    used: set[str] = set()
    merged_list: list[ActiveAttestationRecord] = []
    for item in snap_requests:
        matched = by_session.get(item.session) if item.session is not None else None
        if matched is not None and item.session is not None:
            used.add(item.session)
            merged_list.append(replace(item, cpu_pct=matched.cpu_pct))
        else:
            merged_list.append(item)
    for req in proc_requests:
        if req.session is not None and req.session in used:
            continue
        if kind is RequestKind.PAIRED and snap_requests:
            continue
        merged_list.append(req)
    return merged_list
