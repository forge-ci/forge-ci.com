"""Wire models shared by the ingest endpoint, the store and the browser API."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Annotated, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field

from forge_dash.disk_janitor import (  # noqa: TC001 -- Pydantic model / re-export
    DiskJanitorGatesSquota as DiskJanitorGatesSquota,  # noqa: PLC0414
    DiskJanitorMount as DiskJanitorMount,  # noqa: PLC0414
    DiskJanitorState as DiskJanitorState,  # noqa: PLC0414
    DiskJanitorStatus as DiskJanitorStatus,  # noqa: PLC0414
)
from forge_dash.dispatcher_telemetry import (  # noqa: TC001 -- Pydantic model
    DispatcherTelemetry,
)
from forge_dash.fleet_policy import (  # noqa: TC001 -- Pydantic model
    DeployModeStatus,
    DeployStatus,
    FleetObservation,
)
from forge_dash.janitor_watch import (
    OptionalJanitorReport,  # noqa: TC001 -- Pydantic type
)
from forge_dash.mem_guard import MemGuardReport  # noqa: TC001 -- Pydantic model
from forge_dash.ram_layer import RamLayerReport  # noqa: TC001 -- Pydantic model

# Field names of a sample, in the order the columnar history API emits them.
METRIC_FIELDS: tuple[str, ...] = (
    "cpu_pct",
    "cpu_count",
    "load1",
    "load5",
    "load15",
    "mem_total_bytes",
    "mem_used_bytes",
    "swap_total_bytes",
    "swap_used_bytes",
    "net_rx_bps",
    "net_tx_bps",
    "disk_read_bps",
    "disk_write_bps",
    "uptime_s",
)

_MAX_BYTES = 1 << 50  # 1 PiB: anything larger is a broken agent, not a real host
_MAX_RATE = 1e12  # 1 TB/s


Percent = Annotated[float, Field(ge=0, le=100)]
Celsius = Annotated[float, Field(ge=0, le=150, allow_inf_nan=False)]
Watts = Annotated[float, Field(ge=0, le=10_000, allow_inf_nan=False)]
Mhz = Annotated[float, Field(ge=0, le=20_000, allow_inf_nan=False)]


class PowerProfile(Enum):
    PERFORMANCE = "performance"
    BALANCED = "balanced"
    ECO = "eco"
    CUSTOM = "custom"
    UNMANAGED = "unmanaged"


CoreCount = Annotated[int, Field(ge=0, le=4096)]
JobCount = Annotated[int, Field(ge=0, le=4096)]
Nonnegative = Annotated[float, Field(ge=0, allow_inf_nan=False)]
BoundedBytes = Annotated[int, Field(strict=True, ge=0, le=_MAX_BYTES)]
BoundedRate = Annotated[float, Field(ge=0, le=_MAX_RATE, allow_inf_nan=False)]
DeviceName = Annotated[str, Field(pattern=r"^[a-z0-9]+$", max_length=32)]


class NetworkResourceSource(Enum):
    URL_CACHE = "url-cache"
    APT_CACHE = "apt-cache"
    ACTIONS_CACHE = "actions-cache"
    SNAPSHOT = "snapshot"
    PROXY = "proxy"


class IoStallCategory(Enum):
    FSYNC = "fsync"
    SYNCFS = "syncfs"
    BTRFS_TX_COMMIT = "btrfs_tx_commit"
    BTRFS_META_RSV = "btrfs_meta_rsv"
    XFS_META_LOG = "xfs_meta_log"
    WBT_THROTTLE = "wbt_throttle"
    DISCARD_TRIM = "discard_trim"
    DIRECT_IO_WRITEBACK = "direct_io_writeback"
    PAGE_FAULT_READ = "page_fault_read"
    OTHER = "other"


class IoStallSource(Enum):
    STACK = "stack"
    WCHAN = "wchan"


class DirtyMode(Enum):
    RATIO = "ratio"
    BYTES = "bytes"


class StackStallSource(Enum):
    EBPF = "ebpf"
    PROXY = "proxy"


_JOB_OBSERVATION_MAX_AGE_S = 30.0
_ADMIN_OBSERVATION_MAX_AGE_S = 60.0
_JOB_CLOCK_SKEW_S = 5.0
_MAX_RECORDED_JOBS = 4096


class NetworkResource(BaseModel):
    """One network resource fetched during a sample interval."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    resource: str = Field(min_length=1, max_length=128, pattern=r"^[\x21-\x7e]+$")
    rx_bps: BoundedRate
    cached_bps: BoundedRate = 0.0
    requests: int | None = Field(default=None, ge=0, le=1_000_000)
    source: NetworkResourceSource | None = None


class DiskDiagnostics(BaseModel):
    busy_pct: Percent
    queue_depth: Nonnegative
    await_ms: Nonnegative | None = None
    read_bps: Nonnegative
    write_bps: Nonnegative
    read_iops: Nonnegative | None = None
    write_iops: Nonnegative | None = None
    read_await_ms: Nonnegative | None = None
    write_await_ms: Nonnegative | None = None
    flush_iops: Nonnegative | None = None
    flush_await_ms: Nonnegative | None = None
    discard_iops: Nonnegative | None = None
    discard_bps: Nonnegative | None = None
    discard_await_ms: Nonnegative | None = None
    in_flight: int | None = Field(default=None, ge=0, le=1_000_000)
    is_virtual: bool | None = None


class VmDiagnostics(BaseModel):
    """Page-cache dirty/writeback state and /proc/vmstat pressure rates."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    dirty_bytes: BoundedBytes | None = None
    writeback_bytes: BoundedBytes | None = None
    dirty_limit_bytes: BoundedBytes | None = None
    dirty_limit_pct: Percent | None = None
    dirty_background_limit_bytes: BoundedBytes | None = None
    dirty_background_pct: Nonnegative | None = None
    write_cache_bytes: BoundedBytes | None = None
    write_cache_util_pct: Percent | None = None
    dirty_limit_ram_pct: Percent | None = None
    write_cancel_pct: Percent | None = None
    dirty_mode: DirtyMode | None = None
    dirty_ratio: int | None = Field(default=None, ge=0, le=100)
    dirty_background_ratio: int | None = Field(default=None, ge=0, le=100)
    dirty_expire_centisecs: int | None = Field(default=None, ge=0, le=3_600_000)
    xfs_syncd_centisecs: int | None = Field(default=None, ge=0, le=3_600_000)
    pswpin_ps: Nonnegative | None = None
    pswpout_ps: Nonnegative | None = None
    pgmajfault_ps: Nonnegative | None = None
    compact_stall_ps: Nonnegative | None = None
    allocstall_ps: Nonnegative | None = None
    pgscan_direct_ps: Nonnegative | None = None
    workingset_refault_file_ps: Nonnegative | None = None
    shmem_bytes: BoundedBytes | None = None
    shmem_ram_pct: Percent | None = None
    anon_pages_bytes: BoundedBytes | None = None
    slab_bytes: BoundedBytes | None = None
    slab_reclaimable_bytes: BoundedBytes | None = None
    slab_unreclaimable_bytes: BoundedBytes | None = None
    gh_slice_anon_bytes: BoundedBytes | None = None
    gh_slice_file_bytes: BoundedBytes | None = None
    gh_slice_shmem_bytes: BoundedBytes | None = None
    gh_slice_slab_bytes: BoundedBytes | None = None
    gh_slice_zswapped_bytes: BoundedBytes | None = None


class IoStallCategories(BaseModel):
    """Average D-state thread counts broken down by kernel stall category."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    fsync: Nonnegative = 0.0
    syncfs: Nonnegative = 0.0
    btrfs_tx_commit: Nonnegative = 0.0
    btrfs_meta_rsv: Nonnegative = 0.0
    xfs_meta_log: Nonnegative = 0.0
    wbt_throttle: Nonnegative = 0.0
    discard_trim: Nonnegative = 0.0
    direct_io_writeback: Nonnegative = 0.0
    page_fault_read: Nonnegative = 0.0
    other: Nonnegative = 0.0


class IoStallOffender(BaseModel):
    """Top offending process (comm, category) pair observed in Linux D-state."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    comm: str = Field(pattern=r"^[\x21-\x7e ]{1,32}$")
    category: IoStallCategory
    d_threads_avg: Nonnegative
    o_direct_fds: int | None = Field(default=None, ge=0, le=65_536)
    o_sync_fds: int | None = Field(default=None, ge=0, le=65_536)
    write_bps: BoundedRate | None = None


class IoStallDiagnostics(BaseModel):
    """Aggregated D-state kernel stack or wchan attribution for a sample window."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    source: IoStallSource
    samples: int = Field(ge=1, le=60)
    d_threads_avg: Nonnegative
    d_threads_max: int = Field(ge=0, le=100_000)
    categories: IoStallCategories
    top_offenders: list[IoStallOffender] = Field(default_factory=list, max_length=5)


StackStallCount = Annotated[int, Field(ge=0, le=100_000_000)]


class StackStallCategories(BaseModel):
    """Sampled D-state switch-outs during a five-second window."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    fsync: StackStallCount = 0
    direct_io: StackStallCount = 0
    writeback: StackStallCount = 0
    journal: StackStallCount = 0
    other: StackStallCount = 0


class CgroupStackStalls(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=r"^[1-9][0-9]{0,19}$")
    name: str = Field(pattern=r"^[!-~]{0,127}$")
    categories: StackStallCategories


class StackStallDiagnostics(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    source: StackStallSource
    categories: StackStallCategories
    cgroups: list[CgroupStackStalls] = Field(max_length=16)


class Diagnostics(BaseModel):
    cpu_on_pct: Percent | None = None
    cpu_user_pct: Percent | None = None
    cpu_system_pct: Percent | None = None
    cpu_iowait_pct: Percent | None = None
    cpu_steal_pct: Percent | None = None
    cpu_idle_pct: Percent | None = None
    cpu_throttled_pct: Percent | None = None
    cgroup_throttled_periods_pct: Percent | None = None
    cgroup_throttled_units: int | None = Field(default=None, ge=0, le=4096)
    procs_running: int | None = Field(default=None, ge=0, le=1_000_000)
    procs_blocked: int | None = Field(default=None, ge=0, le=1_000_000)
    cpu_ci_jobs_pct: Percent | None = None
    cpu_attestation_pct: Percent | None = None
    cpu_system_other_pct: Percent | None = None
    cpu_max_core_pct: Percent | None = None
    cpu_busy_cores: CoreCount | None = None
    cpu_temp_max_c: Celsius | None = None
    cpu_power_w: Watts | None = None
    cpu_power_cap_w: Watts | None = None
    chassis_power_w: Watts | None = None
    cpu_freq_avg_mhz: Mhz | None = None
    jobs_ci_running: JobCount | None = None
    jobs_attestation_running: JobCount | None = None
    jobs_total_running: JobCount | None = None
    psi_cpu_some_pct: Percent | None = None
    psi_cpu_full_pct: Percent | None = None
    psi_io_some_pct: Percent | None = None
    psi_io_full_pct: Percent | None = None
    psi_memory_some_pct: Percent | None = None
    psi_memory_full_pct: Percent | None = None
    disk_flush_iops: Nonnegative | None = None
    disk_flush_await_ms: Nonnegative | None = None
    disk_discard_iops: Nonnegative | None = None
    disk_discard_await_ms: Nonnegative | None = None
    disk_max_queue_depth: Nonnegative | None = None
    vm: VmDiagnostics | None = None
    io_stalls: IoStallDiagnostics | None = None
    stack_stalls: StackStallDiagnostics | None = None
    devices: dict[DeviceName, DiskDiagnostics] = Field(default_factory=dict, max_length=16)
    net_resources: list[NetworkResource] | None = Field(default=None, max_length=10)


@dataclass(frozen=True, slots=True)
class DerivedDiagnostics:
    """Historical job-count and attestation-CPU fields derived from a sample."""

    jobs_ci_running: int | None
    jobs_attestation_running: int | None
    jobs_total_running: int | None
    cpu_attestation_pct: float | None


def _is_fresh_observation(
    sample_ts: float, observed_at: float, *, max_age_s: float = _JOB_OBSERVATION_MAX_AGE_S
) -> bool:
    age = sample_ts - observed_at
    return -_JOB_CLOCK_SKEW_S <= age <= max_age_s


def derive_sample_diagnostics(
    sample: Sample, *, attestation_fresh_s: float = _JOB_OBSERVATION_MAX_AGE_S
) -> DerivedDiagnostics:
    """Derive concurrent job counts and attestation CPU for historical time-series storage."""
    existing = sample.diagnostics
    ci_running = existing.jobs_ci_running if existing is not None else None
    if ci_running is None:
        if (
            sample.gh_jobs_running is not None
            and sample.gh_jobs_updated_at is not None
            and _is_fresh_observation(sample.ts, sample.gh_jobs_updated_at)
        ):
            ci_running = min(sample.gh_jobs_running, _MAX_RECORDED_JOBS)
        elif (
            sample.admin_jobs is not None
            and sample.admin_jobs.observed_at > 0
            and -_JOB_CLOCK_SKEW_S
            <= sample.ts - sample.admin_jobs.observed_at
            <= _ADMIN_OBSERVATION_MAX_AGE_S
        ):
            ci_running = min(sample.admin_jobs.quick_busy, _MAX_RECORDED_JOBS)

    att_running = existing.jobs_attestation_running if existing is not None else None
    att_cpu = existing.cpu_attestation_pct if existing is not None else None
    if sample.attestation is not None and _is_fresh_observation(
        sample.ts, sample.attestation.observed_at, max_age_s=attestation_fresh_s
    ):
        if att_running is None:
            att_running = min(sample.attestation.running, _MAX_RECORDED_JOBS)
        if att_cpu is None:
            att_cpu = sample.attestation.cpu_pct

    total_running = existing.jobs_total_running if existing is not None else None
    if total_running is None and (ci_running is not None or att_running is not None):
        total_running = min((ci_running or 0) + (att_running or 0), _MAX_RECORDED_JOBS)

    return DerivedDiagnostics(
        jobs_ci_running=ci_running,
        jobs_attestation_running=att_running,
        jobs_total_running=total_running,
        cpu_attestation_pct=att_cpu,
    )


def enrich_sample_diagnostics(
    sample: Sample, *, attestation_fresh_s: float = _JOB_OBSERVATION_MAX_AGE_S
) -> Sample:
    """Attach derived historical job-count and attestation-CPU counters to ``sample``."""
    derived = derive_sample_diagnostics(sample, attestation_fresh_s=attestation_fresh_s)
    updates: dict[str, int | float] = {}
    existing = sample.diagnostics
    if derived.jobs_ci_running is not None and (
        existing is None or existing.jobs_ci_running is None
    ):
        updates["jobs_ci_running"] = derived.jobs_ci_running
    if derived.jobs_attestation_running is not None and (
        existing is None or existing.jobs_attestation_running is None
    ):
        updates["jobs_attestation_running"] = derived.jobs_attestation_running
    if derived.jobs_total_running is not None and (
        existing is None or existing.jobs_total_running is None
    ):
        updates["jobs_total_running"] = derived.jobs_total_running
    if derived.cpu_attestation_pct is not None and (
        existing is None or existing.cpu_attestation_pct is None
    ):
        updates["cpu_attestation_pct"] = derived.cpu_attestation_pct
    if not updates:
        return sample
    base = existing if existing is not None else Diagnostics()
    return sample.model_copy(update={"diagnostics": base.model_copy(update=updates)})


class AttestationStage(Enum):
    LOCK = "lock"
    PREPARE = "prepare"
    COMMAND = "command"
    POSTPROCESS = "postprocess"
    PUBLISH = "publish"
    SETUP = "setup"
    DYLINT = "dylint"
    GATE = "gate"
    VERIFY = "verify"
    RETURN = "return"


class OutputStream(Enum):
    STDOUT = "stdout"
    STDERR = "stderr"


class AttestationKind(Enum):
    PAIRED = "paired"
    GATE = "gate"


class AttestationOutputLine(BaseModel):
    """One scrubbed stdout or stderr line from an attestation snapshot."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    stream: OutputStream
    text: str = Field(max_length=260)
    t_ms: int | None = Field(default=None, ge=0, le=86_400_000)


class AttestationStageTimings(BaseModel):
    """Whole-millisecond stage durations recorded on the worker."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    lock_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    preparation_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    command_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    postprocessing_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    worker_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    publication_ms: int | None = Field(default=None, ge=0, le=86_400_000)


class AttestationRequest(BaseModel):
    """One active attestation request running on a host."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    command: str = Field(max_length=200)
    crate: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    elapsed_s: Nonnegative
    cpu_pct: Percent
    session: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.:-]{1,80}$")
    kind: AttestationKind | None = None
    action: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    target: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    repo: str | None = Field(
        default=None, pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", max_length=128
    )
    branch: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_./:+@-]{1,128}$")
    commit: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{7,64}$")
    slot: int | None = Field(default=None, ge=0, le=4096)
    stage: AttestationStage | None = None
    stage_elapsed_s: Nonnegative | None = None
    started_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    timings: AttestationStageTimings | None = None
    output_lines_total: int | None = Field(default=None, ge=0)
    output_truncated: bool | None = None
    output_tail: list[AttestationOutputLine] | None = Field(default=None, max_length=60)


class RecentAttestation(BaseModel):
    """One recently completed attestation reported by a worker with output tail."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    session: str = Field(pattern=r"^[A-Za-z0-9_.:-]{1,80}$")
    kind: AttestationKind = AttestationKind.PAIRED
    action: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    crate: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    target: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,128}$")
    repo: str | None = Field(
        default=None, pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", max_length=128
    )
    branch: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_./:+@-]{1,128}$")
    commit: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{7,64}$")
    slot: int | None = Field(default=None, ge=0, le=4096)
    exit_code: int = Field(ge=-255, le=255)
    started_at: float = Field(gt=0, allow_inf_nan=False)
    finished_at: float = Field(gt=0, allow_inf_nan=False)
    timings: AttestationStageTimings | None = None
    output_lines_total: int = Field(default=0, ge=0)
    output_truncated: bool = False
    output_tail: list[AttestationOutputLine] = Field(default_factory=list, max_length=60)


class AttestationPipelineHealth(BaseModel):
    """Configuration and outbox delivery health of a worker's attestation pipeline."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    worker_version: str | None = Field(default=None, max_length=64)
    stats_configured: bool | None = None
    stats_origin: str | None = Field(default=None, max_length=128)
    outbox_pending: int | None = Field(default=None, ge=0, le=65536)
    last_delivery_ok_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    last_delivery_error: str | None = Field(default=None, max_length=200)


class Attestation(BaseModel):
    """Attestation work on a host: paired workers and remote gates."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    running: int = Field(ge=0, le=4096)
    cpu_pct: Percent
    requests: list[AttestationRequest] = Field(default_factory=list, max_length=64)
    observed_at: float = Field(gt=0, allow_inf_nan=False)
    pipeline: AttestationPipelineHealth | None = None
    # The paired worker's warm-slot limit, as soldr published it; absent until it does.
    slots: int | None = Field(default=None, ge=1, le=1024)
    recent: list[RecentAttestation] = Field(default_factory=list, max_length=10)


Short = Annotated[str, Field(max_length=128)]


class CpuHardware(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    model: str = Field(max_length=120)
    sockets: int = Field(ge=1, le=64)
    cores: int = Field(ge=1, le=65536)
    threads: int = Field(ge=1, le=65536)


class DiskKind(Enum):
    NVME = "nvme"
    SSD = "ssd"
    HDD = "hdd"
    VIRTUAL = "virtual"


class DiskHardware(BaseModel):
    """One whole physical disk; ``labels`` are filesystem labels on it or its partitions."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    name: DeviceName
    model: str = Field(max_length=64)
    size_bytes: int = Field(gt=0, le=_MAX_BYTES)
    kind: DiskKind
    labels: list[Short] = Field(default_factory=list, max_length=16)
    mounts: list[Short] = Field(default_factory=list, max_length=8)


class FilesystemHardware(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    type: Literal["btrfs"]
    label: str = Field(max_length=64)
    profile: str = Field(pattern=r"^[a-z0-9]{0,16}$")
    disks: list[DeviceName] = Field(max_length=16)


class HostHardware(BaseModel):
    """Static machine description an agent sends every few minutes."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    cpu: CpuHardware
    mem_total_bytes: int = Field(ge=0, le=_MAX_BYTES)
    disks: list[DiskHardware] = Field(default_factory=list, max_length=16)
    filesystems: list[FilesystemHardware] = Field(default_factory=list, max_length=8)


class SeedMode(Enum):
    WARM = "warm"
    COLD = "cold"
    LEADER = "leader"
    ELECT = "elect"
    NOKEY = "nokey"


class RunnerLane(BaseModel):
    """One dispatcher lane on a host: configured max slots and slots running a job."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    max: int = Field(strict=True, ge=0, le=4096)
    busy: int = Field(strict=True, ge=0, le=4096)
    # Compiled-seed state (gh-runner#279): the gate's mode and the last leader's compile seconds.
    seed_mode: SeedMode | None = None
    seed_compile_s: int | None = Field(default=None, strict=True, ge=0, le=86400)


class AdminRun(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    finished_at: Nonnegative
    duration_s: Nonnegative
    result: str = Field(min_length=1, max_length=32)
    exit_status: int | None = Field(default=None, ge=0, le=255)


class AdminUnit(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(pattern=r"^[a-zA-Z0-9_.@:-]+\.(service|timer)$", max_length=160)
    active: str = Field(min_length=1, max_length=32)
    sub: str = Field(min_length=1, max_length=32)
    oneshot: bool
    last_run: AdminRun | None = None


class AdminJobs(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: Nonnegative
    units: list[AdminUnit] = Field(max_length=64)
    quick_online: int = Field(ge=0, le=4096)
    quick_busy: int = Field(ge=0, le=4096)


SafeKey = Annotated[str, Field(pattern=r"^[a-z0-9_]{1,64}$")]
SafePath = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^/[\x20-\x7e]*$")]


class BtrfsLayerSource(Enum):
    BTRFS = "btrfs"
    QGROUP = "qgroup"
    PARTIAL = "partial"
    EMPTY = "empty"
    UNAVAILABLE = "unavailable"
    MISSING = "missing"


class BtrfsLayerFilesystem(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    path: SafePath
    total_bytes: BoundedBytes
    used_bytes: BoundedBytes
    free_bytes: BoundedBytes


class BtrfsLayerUsage(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    source: BtrfsLayerSource
    total_bytes: BoundedBytes | None = None
    exclusive_bytes: BoundedBytes | None = None
    shared_bytes: BoundedBytes | None = None


class BtrfsLayerSummary(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    total_bytes: BoundedBytes | None = None
    exclusive_bytes: BoundedBytes | None = None
    shared_bytes: BoundedBytes | None = None
    free_bytes: BoundedBytes
    cache_budget_bytes: BoundedBytes | None = None
    over_budget: bool = False


class BtrfsLayerAccounting(BaseModel):
    """Per-layer btrfs shared-vs-exclusive usage snapshot (gh-runner#496)."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: float = Field(gt=0, allow_inf_nan=False)
    filesystem: BtrfsLayerFilesystem
    layers: dict[SafeKey, BtrfsLayerUsage] = Field(default_factory=dict, max_length=16)
    summary: BtrfsLayerSummary


class HostPowerStatus(BaseModel):
    """Live CPU/chassis power telemetry and active policy state from ``/run/forge/power.json``."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: float = Field(gt=0, allow_inf_nan=False)
    profile: PowerProfile
    cpu_power_w: Watts | None = None
    cpu_cap_w: Watts | None = None
    cpu_short_term_cap_w: Watts | None = None
    cpu_baseline_tdp_w: Watts | None = None
    chassis_power_w: Watts | None = None
    chassis_cap_w: Watts | None = None
    circuit_name: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    circuit_max_continuous_w: Watts | None = None
    socket_watts: list[Watts] = Field(default_factory=list, max_length=16)
    avg_freq_mhz: Mhz | None = None
    governor: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_.-]{1,32}$")
    boost_enabled: bool | None = None
    c_states_enabled: bool | None = None
    cap_utilization_pct: float | None = Field(default=None, ge=0, le=500, allow_inf_nan=False)
    tdp_reduction_pct: float | None = Field(default=None, ge=-100, le=100, allow_inf_nan=False)
    policy_drift: bool = False


class FleetEfficiencySummary(BaseModel):
    """Sanitized public aggregate of live fleet power draw, savings and circuit headroom."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    observed_at: float = Field(ge=0, allow_inf_nan=False)
    reporting_hosts: int = Field(ge=0, le=4096)
    total_cpu_power_w: Watts = 0.0
    total_cpu_cap_w: Watts | None = None
    total_baseline_tdp_w: Watts | None = None
    watts_saved_w: Watts | None = None
    avg_tdp_reduction_pct: float | None = Field(default=None, ge=-100, le=100, allow_inf_nan=False)
    total_chassis_power_w: Watts | None = None
    circuit_max_continuous_w: Watts | None = None
    circuit_headroom_pct: float | None = Field(default=None, ge=-100, le=100, allow_inf_nan=False)
    circuit_headroom_warn_pct: float = Field(default=20.0, ge=5.0, le=50.0, allow_inf_nan=False)
    circuit_headroom_warn: bool = False
    avg_peak_cpu_temp_c: Celsius | None = None
    profiles: dict[PowerProfile, int] = Field(default_factory=dict)


class IngestSample(BaseModel):
    """One utilization sample as an agent posts it. The server stamps the time."""

    model_config: ClassVar[ConfigDict] = ConfigDict(extra="forbid", frozen=True)

    cpu_pct: float = Field(ge=0, le=100)
    cpu_count: int = Field(ge=1, le=4096)
    load1: float = Field(ge=0, le=1e5)
    load5: float = Field(ge=0, le=1e5)
    load15: float = Field(ge=0, le=1e5)
    mem_total_bytes: int = Field(gt=0, le=_MAX_BYTES)
    mem_used_bytes: int = Field(ge=0, le=_MAX_BYTES)
    swap_total_bytes: int = Field(ge=0, le=_MAX_BYTES)
    swap_used_bytes: int = Field(ge=0, le=_MAX_BYTES)
    net_rx_bps: float = Field(ge=0, le=_MAX_RATE)
    net_tx_bps: float = Field(ge=0, le=_MAX_RATE)
    disk_read_bps: float = Field(ge=0, le=_MAX_RATE)
    disk_write_bps: float = Field(ge=0, le=_MAX_RATE)
    uptime_s: float = Field(ge=0, le=1e10)
    diagnostics: Diagnostics | None = None
    gh_runner_slots: int | None = Field(default=None, strict=True, ge=0, le=4096)
    gh_runner_slots_updated_at: float | None = Field(
        default=None, strict=True, gt=0, allow_inf_nan=False
    )
    gh_jobs_running: int | None = Field(default=None, strict=True, ge=0, le=2**53 - 1)
    gh_jobs_updated_at: float | None = Field(default=None, strict=True, gt=0, allow_inf_nan=False)
    attestation: Attestation | None = None
    hardware: HostHardware | None = None
    gh_lanes: list[RunnerLane] | None = Field(default=None, max_length=16)
    admin_jobs: AdminJobs | None = None
    fleet: FleetObservation | None = None
    btrfs_layers: BtrfsLayerAccounting | None = None
    disk_janitor: DiskJanitorStatus | None = None
    deploy_mode: DeployModeStatus | None = None
    deploy_status: DeployStatus | None = None
    dispatcher_telemetry: DispatcherTelemetry | None = None
    power: HostPowerStatus | None = None
    ram_layer: RamLayerReport | None = None
    janitor: OptionalJanitorReport = None
    mem_guard: MemGuardReport | None = None


class Sample(IngestSample):
    """A stored sample: the agent's values plus the server receive time (unix seconds)."""

    ts: float

    def metrics(self) -> tuple[float, ...]:
        """Metric values in ``METRIC_FIELDS`` order."""
        return (
            self.cpu_pct,
            float(self.cpu_count),
            self.load1,
            self.load5,
            self.load15,
            float(self.mem_total_bytes),
            float(self.mem_used_bytes),
            float(self.swap_total_bytes),
            float(self.swap_used_bytes),
            self.net_rx_bps,
            self.net_tx_bps,
            self.disk_read_bps,
            self.disk_write_bps,
            self.uptime_s,
        )


from forge_dash.operating_hours import (  # noqa: E402, TC001 -- Pydantic model
    HostOperatingHoursSummary,
)


class HostInfo(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(frozen=True)

    id: str
    label: str
    role: str
    location: str


class HostStatus(BaseModel):
    host: HostInfo
    online: bool
    last_seen: float | None
    latest: Sample | None
    admin_jobs: AdminJobs | None = None
    hardware: HostHardware | None = None
    btrfs_layers: BtrfsLayerAccounting | None = None
    disk_janitor: DiskJanitorStatus | None = None
    deploy_mode: DeployModeStatus | None = None
    dispatcher_telemetry: DispatcherTelemetry | None = None
    power: HostPowerStatus | None = None
    operating_hours: HostOperatingHoursSummary | None = None


class SeriesColumns(BaseModel):
    """Columnar history for one host: ``ts`` plus one list per metric field."""

    ts: list[float]
    columns: dict[str, list[float]]
    diagnostics: list[Diagnostics | None] = Field(default_factory=list)


class History(BaseModel):
    now: float
    seconds: int
    hosts: dict[str, SeriesColumns]
