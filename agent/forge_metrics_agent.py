#!/usr/bin/env python3
"""forge-metrics-agent: push host utilization to forge-ci.com every few seconds.

Standard library only, so it runs on a bare ``python:3.12-alpine`` container.
It reads ``/proc`` and an optional runner snapshot. Run the container with ``--network host`` so
``/proc/net/dev`` shows the host's interfaces; ``/proc/stat``, ``meminfo``,
``loadavg``, ``diskstats`` and ``uptime`` are host-wide even without it.

Environment:
  FORGE_INGEST_URL         e.g. https://forge-ci-com.onrender.com/api/ingest
  FORGE_INGEST_TOKEN_FILE  file holding this host's bearer token (default /etc/forge-metrics/token)
  FORGE_HOST_ID            this host's dashboard id, sent as X-Forge-Host (default: the
                           host's /etc/hostname, mounted at FORGE_HOSTNAME_FILE)
  FORGE_INTERVAL_S         seconds between samples (default 5)
  FORGE_INGEST_FORMAT      json (default) or protobuf: post a forge.telemetry.v1.IngestEnvelope
                           to /api/v2/ingest beside FORGE_INGEST_URL, and fall back to JSON
                           when the server answers 404 or 415
  FORGE_PROC_ROOT          /proc mount (default /proc)
  FORGE_SYS_NET            sysfs net dir used to tell physical NICs (default /sys/class/net)
  FORGE_SYS_ROOT           sysfs root for hardware and CPU package thermals (default /sys)
  FORGE_CGROUP_ROOT        host cgroup v2 root for exact per-workload CPU accounting
                           (default /run/forge-host/cgroup, fallback /sys/fs/cgroup)
  FORGE_DISK_LABELS        host /dev/disk/by-label, mounted read-only
                           (default /run/forge-host/disk-by-label)
  FORGE_BTRFS_LAYERS_SNAPSHOT  btrfs layer accounting JSON
                               (default /run/forge/btrfs-layer-accounting.json)
  FORGE_DISK_JANITOR_SNAPSHOT  disk janitor status JSON (default /run/forge/disk-janitor.json)
  FORGE_DEPLOY_MODE_STATUS     deploy-mode status JSON (default /run/forge/deploy-mode-status.json)
  FORGE_POWER_SNAPSHOT         power telemetry JSON (default /run/forge/power.json)
  FORGE_RAM_LAYER_SNAPSHOT     per-job RAM write layer record
                               (default /run/forge/ram-layer.json)
  FORGE_JANITOR_SNAPSHOT       host janitor warnings and heartbeat
                               (default /run/forge/janitor.json)
  FORGE_REMOTE_GATES_SNAPSHOT  output path for --snapshot-remote-gates
                               (default $FORGE_ATTESTATION_LIVE_DIR/remote-gates.json)

Attestation work (soldr paired-worker requests) is read from the process tree,
which needs the host PID namespace: run the container with ``--pid host``.
"""

from __future__ import annotations

import importlib.util
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple, Protocol

try:
    import _env
    from _env import EnvKey
except ModuleNotFoundError:  # python3 -I omits script dir from sys.path
    _agent_dir = Path(__file__).resolve().parent
    _env_spec = importlib.util.spec_from_file_location("_env", _agent_dir / "_env.py")
    if _env_spec is None or _env_spec.loader is None:
        raise
    _env_mod = importlib.util.module_from_spec(_env_spec)
    sys.modules["_env"] = _env_mod
    _env_spec.loader.exec_module(_env_mod)
    import _env
    from _env import EnvKey

try:
    import remote_gates_snapshot
except ModuleNotFoundError:  # python3 -I omits script dir from sys.path
    _rgs_spec = importlib.util.spec_from_file_location(
        "remote_gates_snapshot",
        Path(__file__).resolve().with_name("remote_gates_snapshot.py"),
    )
    if _rgs_spec is None or _rgs_spec.loader is None:
        raise
    _rgs_mod = importlib.util.module_from_spec(_rgs_spec)
    sys.modules["remote_gates_snapshot"] = _rgs_mod
    _rgs_spec.loader.exec_module(_rgs_mod)
    import remote_gates_snapshot

try:
    from forge_metrics.types import (
        MAX_TELEMETRY_JSON_BYTES,
        BtrfsLayerSource,
        CpuWorkloadCategory,
        DeployModePhase,
        DirtyMode,
        DiskJanitorState,
        DiskKind,
        FilesystemType,
        MaterializeState,
        NetworkResourceSource,
        PowerProfile,
        ProjectQuotaFsType,
        RedeployMode,
        RequestKind,
        SeedMode,
        StaticLaneStatusKind,
    )
except ModuleNotFoundError:  # python3 -I omits script dir from sys.path
    _pkg_dir = Path(__file__).resolve().with_name("forge_metrics")
    _pkg_spec = importlib.util.spec_from_file_location(
        "forge_metrics",
        _pkg_dir / "__init__.py",
        submodule_search_locations=[str(_pkg_dir)],
    )
    if _pkg_spec is None or _pkg_spec.loader is None:
        raise
    _pkg_mod = importlib.util.module_from_spec(_pkg_spec)
    sys.modules["forge_metrics"] = _pkg_mod
    _pkg_spec.loader.exec_module(_pkg_mod)
    from forge_metrics.types import (
        MAX_TELEMETRY_JSON_BYTES,
        BtrfsLayerSource,
        CpuWorkloadCategory,
        DeployModePhase,
        DirtyMode,
        DiskJanitorState,
        DiskKind,
        FilesystemType,
        MaterializeState,
        NetworkResourceSource,
        PowerProfile,
        ProjectQuotaFsType,
        RedeployMode,
        RequestKind,
        SeedMode,
        StaticLaneStatusKind,
    )

from forge_metrics.admin_fleet import (
    ADMIN_SNAPSHOT,
    AdminJobsSnapshot,
    AdminRun,
    AdminUnit,
    DeployMarker,
    DrainIntent,
    FleetObservation,
    admin_units,
    attach_admin_jobs,
    attach_fleet_observation,
    fleet_observation,
    quick_runner_counts,
    read_boot_id,
    snapshot_admin_jobs,
)
from forge_metrics.attestation import (
    AttestationScanner,
    Task,
    is_attestation_server,
    is_remote_gate_worker,
    parse_task,
    short_command,
)
from forge_metrics.fleet_telemetry import (
    DEPLOY_MODE_STATUS_SNAPSHOT,
    LANE_REPORT_SNAPSHOT,
    POWER_SNAPSHOT,
    DeployModeTelemetry,
    HostPowerTelemetry,
    _attach_power_telemetry,
    parse_power_status,
    read_deploy_mode,
    read_deploy_status,
    read_dispatcher_telemetry,
    read_power_status,
)
from forge_metrics.hardware import (
    BlockDevice,
    CpuInfo,
    Filesystem,
    Hardware,
    HardwareReporter,
    collect_hardware,
    parse_cpuinfo,
)
from forge_metrics.ingest import (
    COLD_RESYNC_S,
    EXTRA_FORBIDDEN_COOLDOWN_S,
    OPTIONAL_INGEST_FIELDS,
    PB_ENUM_NUMBERS,
    PB_MESSAGES,
    ColdTelemetryGate,
    HostIngestPayload,
    HostIngestPayloadWire,
    IngestFieldFilter,
    IngestResponse,
    IngestSender,
    PbField,
    build_sender,
    canonical_json,
    content_digest,
    describe_failure,
    encode_ingest_envelope,
    ingest_v2_url,
    parse_extra_forbidden_fields,
    parse_rejected_optional_fields,
    push_sample,
    read_host_id,
    send_sample,
)
from forge_metrics.net_fetch import (
    NET_FETCH_SNAPSHOT,
    NGINX_LOG_DIR,
    NetworkFetchMonitor,
    parse_actions_cache_line,
    parse_apt_cache_line,
    parse_url_cache_line,
    read_net_fetch_snapshot,
    sanitize_net_resource,
)
from forge_metrics.stalls import (
    IO_STALL_SNAPSHOT,
    PROC_ROOT,
    StallDiagnosticsWire,
    classify_stall,
    classify_stall_stack,
    read_io_stalls,
    read_stack_stalls,
    snapshot_io_stalls,
    stall_diagnostics as _stall_diagnostics,
)
from forge_metrics.storage_telemetry import (
    BTRFS_LAYERS_SNAPSHOT,
    DISK_JANITOR_SNAPSHOT,
    JANITOR_SNAPSHOT,
    JANITOR_WIRE_BUDGET,
    MEM_GUARD_SNAPSHOT,
    RAM_LAYER_SNAPSHOT,
    RAM_LAYER_WIRE_BUDGET,
    BtrfsLayerFilesystem,
    BtrfsLayersTelemetry,
    BtrfsLayerSummary,
    BtrfsLayerUsage,
    DiskJanitorGatesSquota,
    DiskJanitorMount,
    DiskJanitorTelemetry,
    read_btrfs_layers,
    read_disk_janitor,
    read_janitor,
    read_mem_guard,
    read_ram_layer,
)
from forge_metrics.system_metrics import (
    MAX_BACKOFF_S,
    CgroupCpuMonitor,
    Counters,
    DiskSample,
    Lane,
    Proc,
    RunnerJobsWire,
    RunnerLanesWire,
    count_cpus,
    current_runner_jobs,
    is_physical,
    parse_cgroup_usage_usec,
    parse_cpu,
    parse_cpu_cores,
    parse_disk,
    parse_meminfo,
    parse_net,
    rate,
    read_cpu_temp_max_c,
    read_runner_jobs,
    read_runner_lanes,
    resolve_cgroup_root,
    summarize_cpu_cores,
    vm_diagnostics,
)
from remote_gates_snapshot import (
    ATTESTATION_SNAPSHOT_DIR,
    GATE_SNAPSHOT,
    SYSTEMCTL_TIMEOUT_S,
    AttestationStage,
    GateOutputLineWire,
    OutputStream,
    journalctl_tail,
    log,
    parse_gate_journal_lines,
    remote_gates_snapshot_path,
    scrub_output_text,
    systemctl,
)

__all__ = [
    "ADMIN_SNAPSHOT",
    "ATTESTATION_SNAPSHOT_DIR",
    "BTRFS_LAYERS_SNAPSHOT",
    "COLD_RESYNC_S",
    "DEPLOY_MODE_STATUS_SNAPSHOT",
    "DISK_JANITOR_SNAPSHOT",
    "EXTRA_FORBIDDEN_COOLDOWN_S",
    "GATE_SNAPSHOT",
    "IO_STALL_SNAPSHOT",
    "JANITOR_SNAPSHOT",
    "JANITOR_WIRE_BUDGET",
    "LANE_REPORT_SNAPSHOT",
    "MAX_BACKOFF_S",
    "MAX_TELEMETRY_JSON_BYTES",
    "MEM_GUARD_SNAPSHOT",
    "NET_FETCH_SNAPSHOT",
    "NGINX_LOG_DIR",
    "OPTIONAL_INGEST_FIELDS",
    "PB_ENUM_NUMBERS",
    "PB_MESSAGES",
    "POWER_SNAPSHOT",
    "PROC_ROOT",
    "RAM_LAYER_SNAPSHOT",
    "RAM_LAYER_WIRE_BUDGET",
    "SYSTEMCTL_TIMEOUT_S",
    "AdminJobsSnapshot",
    "AdminRun",
    "AdminUnit",
    "AttestationScanner",
    "AttestationStage",
    "BlockDevice",
    "BtrfsLayerFilesystem",
    "BtrfsLayerSource",
    "BtrfsLayerSummary",
    "BtrfsLayerUsage",
    "BtrfsLayersTelemetry",
    "CgroupCpuMonitor",
    "ColdTelemetryGate",
    "Counters",
    "CpuInfo",
    "CpuWorkloadCategory",
    "DeployMarker",
    "DeployModePhase",
    "DeployModeTelemetry",
    "DirtyMode",
    "DiskJanitorGatesSquota",
    "DiskJanitorMount",
    "DiskJanitorState",
    "DiskJanitorTelemetry",
    "DiskKind",
    "DiskSample",
    "DrainIntent",
    "Filesystem",
    "FilesystemType",
    "FleetObservation",
    "Hardware",
    "HardwareReporter",
    "HostIngestPayload",
    "HostPowerTelemetry",
    "IngestFieldFilter",
    "IngestResponse",
    "IngestSender",
    "Lane",
    "MaterializeState",
    "NetworkFetchMonitor",
    "NetworkResourceSource",
    "OutputStream",
    "PbField",
    "PowerProfile",
    "Proc",
    "ProjectQuotaFsType",
    "RedeployMode",
    "RequestKind",
    "SeedMode",
    "StaticLaneStatusKind",
    "Task",
    "admin_units",
    "attach_admin_jobs",
    "attach_fleet_observation",
    "attach_host_telemetry",
    "build_sender",
    "canonical_json",
    "classify_stall",
    "classify_stall_stack",
    "collect_hardware",
    "content_digest",
    "count_cpus",
    "current_runner_jobs",
    "describe_failure",
    "encode_ingest_envelope",
    "fleet_observation",
    "ingest_v2_url",
    "is_attestation_server",
    "is_physical",
    "is_remote_gate_worker",
    "journalctl_tail",
    "log",
    "main",
    "parse_actions_cache_line",
    "parse_apt_cache_line",
    "parse_cgroup_usage_usec",
    "parse_cpu",
    "parse_cpu_cores",
    "parse_cpuinfo",
    "parse_disk",
    "parse_extra_forbidden_fields",
    "parse_gate_journal",
    "parse_meminfo",
    "parse_net",
    "parse_power_status",
    "parse_rejected_optional_fields",
    "parse_task",
    "parse_url_cache_line",
    "push_sample",
    "quick_runner_counts",
    "rate",
    "read_boot_id",
    "read_btrfs_layers",
    "read_cpu_temp_max_c",
    "read_deploy_mode",
    "read_deploy_status",
    "read_disk_janitor",
    "read_dispatcher_telemetry",
    "read_host_id",
    "read_io_stalls",
    "read_janitor",
    "read_mem_guard",
    "read_net_fetch_snapshot",
    "read_power_status",
    "read_ram_layer",
    "read_runner_jobs",
    "read_runner_lanes",
    "read_stack_stalls",
    "remote_gates_snapshot_path",
    "resolve_cgroup_root",
    "sanitize_net_resource",
    "scrub_output_text",
    "send_sample",
    "short_command",
    "snapshot_admin_jobs",
    "snapshot_io_stalls",
    "snapshot_remote_gates",
    "stall_diagnostics",
    "summarize_cpu_cores",
    "systemctl",
    "vm_diagnostics",
]


class _TelemetryTarget(Protocol):
    def __setitem__(self, key: str, value: object, /) -> None: ...

    def get(self, key: str, /) -> object: ...


class _Monitors(NamedTuple):
    proc: Proc
    hardware: HardwareReporter


class ParsedGateJournal(NamedTuple):
    stage: AttestationStage | None
    tail: list[GateOutputLineWire]


def stall_diagnostics(
    proc: Path = PROC_ROOT,
    blocked: int | None = None,
) -> StallDiagnosticsWire:
    """Delegate to ``forge_metrics.stalls`` while preserving module-level monkeypatching."""
    return _stall_diagnostics(proc, blocked, read_stack_stalls_fn=read_stack_stalls)


def parse_gate_journal(lines: list[str]) -> ParsedGateJournal:
    parsed = parse_gate_journal_lines(lines)
    return ParsedGateJournal(parsed.stage, [line.to_wire() for line in parsed.tail])


def snapshot_remote_gates(path: Path) -> None:
    remote_gates_snapshot.snapshot_remote_gates(
        path,
        systemctl_fn=systemctl,
        journalctl_tail_fn=journalctl_tail,
        log_fn=log,
    )


def attach_host_telemetry(  # noqa: PLR0913
    values: _TelemetryTarget | HostIngestPayloadWire,
    now: float,
    *,
    btrfs_layers_path: Path = BTRFS_LAYERS_SNAPSHOT,
    disk_janitor_path: Path = DISK_JANITOR_SNAPSHOT,
    deploy_mode_path: Path = DEPLOY_MODE_STATUS_SNAPSHOT,
    lane_report_path: Path = LANE_REPORT_SNAPSHOT,
    power_path: Path = POWER_SNAPSHOT,
    ram_layer_path: Path = RAM_LAYER_SNAPSHOT,
    janitor_path: Path = JANITOR_SNAPSHOT,
    mem_guard_path: Path = MEM_GUARD_SNAPSHOT,
) -> None:
    """Attach the optional host snapshots (btrfs, janitors, deploy, power, RAM layer, mem guard)."""
    btrfs_layers = read_btrfs_layers(btrfs_layers_path, now)
    if btrfs_layers is not None:
        values["btrfs_layers"] = btrfs_layers
    disk_janitor = read_disk_janitor(disk_janitor_path, now)
    if disk_janitor is not None:
        values["disk_janitor"] = disk_janitor
    deploy_mode = read_deploy_mode(deploy_mode_path, now)
    if deploy_mode is not None:
        values["deploy_mode"] = deploy_mode
    deploy_status = read_deploy_status(lane_report_path, now)
    if deploy_status is not None:
        values["deploy_status"] = deploy_status
    dispatcher_telemetry = read_dispatcher_telemetry(lane_report_path, now)
    if dispatcher_telemetry is not None:
        values["dispatcher_telemetry"] = dispatcher_telemetry
    ram_layer = read_ram_layer(ram_layer_path, now)
    if ram_layer is not None:
        values["ram_layer"] = ram_layer
    janitor = read_janitor(janitor_path)
    if janitor is not None:
        values["janitor"] = janitor
    _attach_power_telemetry(values, power_path, now)
    mem_guard = read_mem_guard(mem_guard_path, now)
    if mem_guard is not None:
        values["mem_guard"] = mem_guard


def _merge_runner_jobs(values: HostIngestPayloadWire, jobs: RunnerJobsWire) -> None:
    if "gh_jobs_running" in jobs:
        values["gh_jobs_running"] = jobs["gh_jobs_running"]
    if "gh_jobs_updated_at" in jobs:
        values["gh_jobs_updated_at"] = jobs["gh_jobs_updated_at"]
    if "gh_runner_slots" in jobs:
        values["gh_runner_slots"] = jobs["gh_runner_slots"]
    if "gh_runner_slots_updated_at" in jobs:
        values["gh_runner_slots_updated_at"] = jobs["gh_runner_slots_updated_at"]


def _merge_runner_lanes(values: HostIngestPayloadWire, lanes: RunnerLanesWire) -> None:
    if "gh_runner_slots" in lanes:
        values["gh_runner_slots"] = lanes["gh_runner_slots"]
    if "gh_runner_slots_updated_at" in lanes:
        values["gh_runner_slots_updated_at"] = lanes["gh_runner_slots_updated_at"]
    if "gh_lanes" in lanes:
        values["gh_lanes"] = lanes["gh_lanes"]


def _build_monitors() -> _Monitors:
    proc_root = Path(_env.get(EnvKey.FORGE_PROC_ROOT, "/proc"))
    sys_root = Path(_env.get(EnvKey.FORGE_SYS_ROOT, "/sys"))
    snapshot_dir = Path(_env.get(EnvKey.FORGE_ATTESTATION_LIVE_DIR, str(ATTESTATION_SNAPSHOT_DIR)))
    nginx_log_dir = Path(_env.get(EnvKey.FORGE_NGINX_LOG_DIR, str(NGINX_LOG_DIR)))
    net_fetch_snapshot = Path(_env.get(EnvKey.FORGE_NET_FETCH_SNAPSHOT, str(NET_FETCH_SNAPSHOT)))
    cgroup_root = resolve_cgroup_root(_env.get(EnvKey.FORGE_CGROUP_ROOT))
    proc = Proc(
        proc_root,
        Path(_env.get(EnvKey.FORGE_SYS_NET, "/sys/class/net")),
        AttestationScanner(proc_root, snapshot_dir=snapshot_dir),
        NetworkFetchMonitor(nginx_log_dir, net_fetch_snapshot),
        cgroup_cpu=CgroupCpuMonitor(cgroup_root),
        sys_root=sys_root,
    )
    hardware = HardwareReporter(
        proc_root,
        sys_root,
        Path(_env.get(EnvKey.FORGE_DISK_LABELS, "/run/forge-host/disk-by-label")),
    )
    return _Monitors(proc, hardware)


@dataclass(frozen=True, slots=True)
class _HostTelemetryPaths:
    btrfs_layers: Path
    disk_janitor: Path
    deploy_mode: Path
    power: Path
    ram_layer: Path
    janitor: Path
    mem_guard: Path


def _load_telemetry_paths() -> _HostTelemetryPaths:
    return _HostTelemetryPaths(
        btrfs_layers=Path(_env.get(EnvKey.FORGE_BTRFS_LAYERS_SNAPSHOT, str(BTRFS_LAYERS_SNAPSHOT))),
        disk_janitor=Path(_env.get(EnvKey.FORGE_DISK_JANITOR_SNAPSHOT, str(DISK_JANITOR_SNAPSHOT))),
        deploy_mode=Path(
            _env.get(EnvKey.FORGE_DEPLOY_MODE_STATUS, str(DEPLOY_MODE_STATUS_SNAPSHOT))
        ),
        power=Path(_env.get(EnvKey.FORGE_POWER_SNAPSHOT, str(POWER_SNAPSHOT))),
        ram_layer=Path(_env.get(EnvKey.FORGE_RAM_LAYER_SNAPSHOT, str(RAM_LAYER_SNAPSHOT))),
        janitor=Path(_env.get(EnvKey.FORGE_JANITOR_SNAPSHOT, str(JANITOR_SNAPSHOT))),
        mem_guard=Path(_env.get(EnvKey.FORGE_MEM_GUARD_SNAPSHOT, str(MEM_GUARD_SNAPSHOT))),
    )


def main() -> int:
    url = _env.get(EnvKey.FORGE_INGEST_URL, "")
    if not url.startswith("https://"):
        log("FORGE_INGEST_URL must be an https:// URL")
        return 2
    token_file = Path(_env.get(EnvKey.FORGE_INGEST_TOKEN_FILE, "/etc/forge-metrics/token"))
    token = token_file.read_text(encoding="ascii").strip()
    host = _env.get(EnvKey.FORGE_HOST_ID, "").strip() or read_host_id(
        Path(_env.get(EnvKey.FORGE_HOSTNAME_FILE, "/etc/forge-host/hostname"))
    )
    interval = float(_env.get(EnvKey.FORGE_INTERVAL_S, "5"))
    paths = _load_telemetry_paths()
    monitors = _build_monitors()
    proc, hardware = monitors.proc, monitors.hardware

    sender = build_sender(url, token, host, _env.get(EnvKey.FORGE_INGEST_FORMAT, "json"))
    if sender is None:
        return 2

    prev = proc.counters().counters
    field_filter = IngestFieldFilter()
    cold_gate = ColdTelemetryGate()
    backoff = interval
    failing = False
    log(f"pushing to {url} every {interval:g}s as host={host or 'unknown (legacy)'}")
    while True:
        time.sleep(backoff)
        sample_result = proc.sample(prev)
        values, prev = sample_result.payload, sample_result.counters
        now = time.time()
        _merge_runner_jobs(values, current_runner_jobs(Path("/run/forge"), now))
        _merge_runner_lanes(values, read_runner_lanes(Path("/run/forge/runner-lanes.json"), now))
        attach_fleet_observation(values, host)
        attach_host_telemetry(
            values,
            now,
            btrfs_layers_path=paths.btrfs_layers,
            disk_janitor_path=paths.disk_janitor,
            deploy_mode_path=paths.deploy_mode,
            power_path=paths.power,
            ram_layer_path=paths.ram_layer,
            janitor_path=paths.janitor,
            mem_guard_path=paths.mem_guard,
        )
        attach_admin_jobs(values, host, ADMIN_SNAPSHOT, now)
        hardware.attach(values, time.monotonic())
        code = push_sample(sender, cold_gate, field_filter, values)
        if code in {401, 403}:  # a bad or misplaced token never heals by retrying fast
            if not failing:
                log(describe_failure(code))
            failing = True
            backoff = MAX_BACKOFF_S
        elif 200 <= code < 300:  # noqa: PLR2004
            hardware.sent(time.monotonic())
            if failing:
                log("ingest recovered")
            failing = False
            backoff = interval
        else:
            if not failing:
                log(f"{describe_failure(code)}; backing off")
            failing = True
            backoff = min(MAX_BACKOFF_S, backoff * 2)


if __name__ == "__main__":
    if sys.argv[1:] == ["--snapshot-admin-jobs"]:
        snapshot_admin_jobs(ADMIN_SNAPSHOT)
    elif sys.argv[1:] == ["--snapshot-remote-gates"]:
        snapshot_remote_gates(remote_gates_snapshot_path())
    elif sys.argv[1:] == ["--snapshot-io-stalls"]:
        snapshot_io_stalls(IO_STALL_SNAPSHOT)
    else:
        sys.exit(main())
