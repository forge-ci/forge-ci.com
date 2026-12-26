# Generated from schemas/telemetry.proto by forge_dash.export_proto. Do not edit.

from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar

from google.protobuf import descriptor as _descriptor, message as _message
from google.protobuf.internal import (
    containers as _containers,
    enum_type_wrapper as _enum_type_wrapper,
)

DESCRIPTOR: _descriptor.FileDescriptor

class DirtyMode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    DIRTY_MODE_UNSPECIFIED: _ClassVar[DirtyMode]
    DIRTY_MODE_RATIO: _ClassVar[DirtyMode]
    DIRTY_MODE_BYTES: _ClassVar[DirtyMode]

class IoStallSource(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    IO_STALL_SOURCE_UNSPECIFIED: _ClassVar[IoStallSource]
    IO_STALL_SOURCE_STACK: _ClassVar[IoStallSource]
    IO_STALL_SOURCE_WCHAN: _ClassVar[IoStallSource]

class IoStallCategory(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    IO_STALL_CATEGORY_UNSPECIFIED: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_FSYNC: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_SYNCFS: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_BTRFS_TX_COMMIT: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_BTRFS_META_RSV: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_XFS_META_LOG: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_WBT_THROTTLE: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_DISCARD_TRIM: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_DIRECT_IO_WRITEBACK: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_PAGE_FAULT_READ: _ClassVar[IoStallCategory]
    IO_STALL_CATEGORY_OTHER: _ClassVar[IoStallCategory]

class StackStallSource(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    STACK_STALL_SOURCE_UNSPECIFIED: _ClassVar[StackStallSource]
    STACK_STALL_SOURCE_EBPF: _ClassVar[StackStallSource]
    STACK_STALL_SOURCE_PROXY: _ClassVar[StackStallSource]

class NetworkResourceSource(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    NETWORK_RESOURCE_SOURCE_UNSPECIFIED: _ClassVar[NetworkResourceSource]
    NETWORK_RESOURCE_SOURCE_URL_CACHE: _ClassVar[NetworkResourceSource]
    NETWORK_RESOURCE_SOURCE_APT_CACHE: _ClassVar[NetworkResourceSource]
    NETWORK_RESOURCE_SOURCE_ACTIONS_CACHE: _ClassVar[NetworkResourceSource]
    NETWORK_RESOURCE_SOURCE_SNAPSHOT: _ClassVar[NetworkResourceSource]
    NETWORK_RESOURCE_SOURCE_PROXY: _ClassVar[NetworkResourceSource]

class PowerProfile(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    POWER_PROFILE_UNSPECIFIED: _ClassVar[PowerProfile]
    POWER_PROFILE_PERFORMANCE: _ClassVar[PowerProfile]
    POWER_PROFILE_BALANCED: _ClassVar[PowerProfile]
    POWER_PROFILE_ECO: _ClassVar[PowerProfile]
    POWER_PROFILE_CUSTOM: _ClassVar[PowerProfile]
    POWER_PROFILE_UNMANAGED: _ClassVar[PowerProfile]

class ScheduleState(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    SCHEDULE_STATE_UNSPECIFIED: _ClassVar[ScheduleState]
    SCHEDULE_STATE_ALWAYS_ON: _ClassVar[ScheduleState]
    SCHEDULE_STATE_ACTIVE: _ClassVar[ScheduleState]
    SCHEDULE_STATE_DRAINING: _ClassVar[ScheduleState]
    SCHEDULE_STATE_FORCE_KILL: _ClassVar[ScheduleState]
    SCHEDULE_STATE_SCHEDULED_OFF: _ClassVar[ScheduleState]

class SeedMode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    SEED_MODE_UNSPECIFIED: _ClassVar[SeedMode]
    SEED_MODE_WARM: _ClassVar[SeedMode]
    SEED_MODE_COLD: _ClassVar[SeedMode]
    SEED_MODE_LEADER: _ClassVar[SeedMode]
    SEED_MODE_ELECT: _ClassVar[SeedMode]
    SEED_MODE_NOKEY: _ClassVar[SeedMode]

class DiagMetricId(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__: tuple[str, ...] = ()
    DIAG_METRIC_ID_UNSPECIFIED: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_ON_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_USER_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_SYSTEM_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_IOWAIT_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_STEAL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_IDLE_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_THROTTLED_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CGROUP_THROTTLED_PERIODS_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CGROUP_THROTTLED_UNITS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PROCS_RUNNING: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PROCS_BLOCKED: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_CI_JOBS_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_ATTESTATION_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_SYSTEM_OTHER_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_MAX_CORE_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_BUSY_CORES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_TEMP_MAX_C: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_POWER_W: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_POWER_CAP_W: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CHASSIS_POWER_W: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_CPU_FREQ_AVG_MHZ: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_JOBS_CI_RUNNING: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_JOBS_ATTESTATION_RUNNING: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_JOBS_TOTAL_RUNNING: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_CPU_SOME_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_CPU_FULL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_IO_SOME_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_IO_FULL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_MEMORY_SOME_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_PSI_MEMORY_FULL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_DISK_FLUSH_IOPS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_DISK_FLUSH_AWAIT_MS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_DISK_DISCARD_IOPS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_DISK_DISCARD_AWAIT_MS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_DISK_MAX_QUEUE_DEPTH: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_WRITEBACK_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_LIMIT_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_LIMIT_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_LIMIT_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_WRITE_CACHE_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_WRITE_CACHE_UTIL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_LIMIT_RAM_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_WRITE_CANCEL_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_MODE: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_RATIO: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_RATIO: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_DIRTY_EXPIRE_CENTISECS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_XFS_SYNCD_CENTISECS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_PSWPIN_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_PSWPOUT_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_PGMAJFAULT_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_COMPACT_STALL_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_ALLOCSTALL_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_PGSCAN_DIRECT_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_WORKINGSET_REFAULT_FILE_PS: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_SHMEM_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_SHMEM_RAM_PCT: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_ANON_PAGES_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_SLAB_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_SLAB_RECLAIMABLE_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_SLAB_UNRECLAIMABLE_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_GH_SLICE_ANON_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_GH_SLICE_FILE_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_GH_SLICE_SHMEM_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_GH_SLICE_SLAB_BYTES: _ClassVar[DiagMetricId]
    DIAG_METRIC_ID_VM_GH_SLICE_ZSWAPPED_BYTES: _ClassVar[DiagMetricId]

DIRTY_MODE_UNSPECIFIED: DirtyMode
DIRTY_MODE_RATIO: DirtyMode
DIRTY_MODE_BYTES: DirtyMode
IO_STALL_SOURCE_UNSPECIFIED: IoStallSource
IO_STALL_SOURCE_STACK: IoStallSource
IO_STALL_SOURCE_WCHAN: IoStallSource
IO_STALL_CATEGORY_UNSPECIFIED: IoStallCategory
IO_STALL_CATEGORY_FSYNC: IoStallCategory
IO_STALL_CATEGORY_SYNCFS: IoStallCategory
IO_STALL_CATEGORY_BTRFS_TX_COMMIT: IoStallCategory
IO_STALL_CATEGORY_BTRFS_META_RSV: IoStallCategory
IO_STALL_CATEGORY_XFS_META_LOG: IoStallCategory
IO_STALL_CATEGORY_WBT_THROTTLE: IoStallCategory
IO_STALL_CATEGORY_DISCARD_TRIM: IoStallCategory
IO_STALL_CATEGORY_DIRECT_IO_WRITEBACK: IoStallCategory
IO_STALL_CATEGORY_PAGE_FAULT_READ: IoStallCategory
IO_STALL_CATEGORY_OTHER: IoStallCategory
STACK_STALL_SOURCE_UNSPECIFIED: StackStallSource
STACK_STALL_SOURCE_EBPF: StackStallSource
STACK_STALL_SOURCE_PROXY: StackStallSource
NETWORK_RESOURCE_SOURCE_UNSPECIFIED: NetworkResourceSource
NETWORK_RESOURCE_SOURCE_URL_CACHE: NetworkResourceSource
NETWORK_RESOURCE_SOURCE_APT_CACHE: NetworkResourceSource
NETWORK_RESOURCE_SOURCE_ACTIONS_CACHE: NetworkResourceSource
NETWORK_RESOURCE_SOURCE_SNAPSHOT: NetworkResourceSource
NETWORK_RESOURCE_SOURCE_PROXY: NetworkResourceSource
POWER_PROFILE_UNSPECIFIED: PowerProfile
POWER_PROFILE_PERFORMANCE: PowerProfile
POWER_PROFILE_BALANCED: PowerProfile
POWER_PROFILE_ECO: PowerProfile
POWER_PROFILE_CUSTOM: PowerProfile
POWER_PROFILE_UNMANAGED: PowerProfile
SCHEDULE_STATE_UNSPECIFIED: ScheduleState
SCHEDULE_STATE_ALWAYS_ON: ScheduleState
SCHEDULE_STATE_ACTIVE: ScheduleState
SCHEDULE_STATE_DRAINING: ScheduleState
SCHEDULE_STATE_FORCE_KILL: ScheduleState
SCHEDULE_STATE_SCHEDULED_OFF: ScheduleState
SEED_MODE_UNSPECIFIED: SeedMode
SEED_MODE_WARM: SeedMode
SEED_MODE_COLD: SeedMode
SEED_MODE_LEADER: SeedMode
SEED_MODE_ELECT: SeedMode
SEED_MODE_NOKEY: SeedMode
DIAG_METRIC_ID_UNSPECIFIED: DiagMetricId
DIAG_METRIC_ID_CPU_ON_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_USER_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_SYSTEM_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_IOWAIT_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_STEAL_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_IDLE_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_THROTTLED_PCT: DiagMetricId
DIAG_METRIC_ID_CGROUP_THROTTLED_PERIODS_PCT: DiagMetricId
DIAG_METRIC_ID_CGROUP_THROTTLED_UNITS: DiagMetricId
DIAG_METRIC_ID_PROCS_RUNNING: DiagMetricId
DIAG_METRIC_ID_PROCS_BLOCKED: DiagMetricId
DIAG_METRIC_ID_CPU_CI_JOBS_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_ATTESTATION_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_SYSTEM_OTHER_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_MAX_CORE_PCT: DiagMetricId
DIAG_METRIC_ID_CPU_BUSY_CORES: DiagMetricId
DIAG_METRIC_ID_CPU_TEMP_MAX_C: DiagMetricId
DIAG_METRIC_ID_CPU_POWER_W: DiagMetricId
DIAG_METRIC_ID_CPU_POWER_CAP_W: DiagMetricId
DIAG_METRIC_ID_CHASSIS_POWER_W: DiagMetricId
DIAG_METRIC_ID_CPU_FREQ_AVG_MHZ: DiagMetricId
DIAG_METRIC_ID_JOBS_CI_RUNNING: DiagMetricId
DIAG_METRIC_ID_JOBS_ATTESTATION_RUNNING: DiagMetricId
DIAG_METRIC_ID_JOBS_TOTAL_RUNNING: DiagMetricId
DIAG_METRIC_ID_PSI_CPU_SOME_PCT: DiagMetricId
DIAG_METRIC_ID_PSI_CPU_FULL_PCT: DiagMetricId
DIAG_METRIC_ID_PSI_IO_SOME_PCT: DiagMetricId
DIAG_METRIC_ID_PSI_IO_FULL_PCT: DiagMetricId
DIAG_METRIC_ID_PSI_MEMORY_SOME_PCT: DiagMetricId
DIAG_METRIC_ID_PSI_MEMORY_FULL_PCT: DiagMetricId
DIAG_METRIC_ID_DISK_FLUSH_IOPS: DiagMetricId
DIAG_METRIC_ID_DISK_FLUSH_AWAIT_MS: DiagMetricId
DIAG_METRIC_ID_DISK_DISCARD_IOPS: DiagMetricId
DIAG_METRIC_ID_DISK_DISCARD_AWAIT_MS: DiagMetricId
DIAG_METRIC_ID_DISK_MAX_QUEUE_DEPTH: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_WRITEBACK_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_LIMIT_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_LIMIT_PCT: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_LIMIT_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_PCT: DiagMetricId
DIAG_METRIC_ID_VM_WRITE_CACHE_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_WRITE_CACHE_UTIL_PCT: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_LIMIT_RAM_PCT: DiagMetricId
DIAG_METRIC_ID_VM_WRITE_CANCEL_PCT: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_MODE: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_RATIO: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_BACKGROUND_RATIO: DiagMetricId
DIAG_METRIC_ID_VM_DIRTY_EXPIRE_CENTISECS: DiagMetricId
DIAG_METRIC_ID_VM_XFS_SYNCD_CENTISECS: DiagMetricId
DIAG_METRIC_ID_VM_PSWPIN_PS: DiagMetricId
DIAG_METRIC_ID_VM_PSWPOUT_PS: DiagMetricId
DIAG_METRIC_ID_VM_PGMAJFAULT_PS: DiagMetricId
DIAG_METRIC_ID_VM_COMPACT_STALL_PS: DiagMetricId
DIAG_METRIC_ID_VM_ALLOCSTALL_PS: DiagMetricId
DIAG_METRIC_ID_VM_PGSCAN_DIRECT_PS: DiagMetricId
DIAG_METRIC_ID_VM_WORKINGSET_REFAULT_FILE_PS: DiagMetricId
DIAG_METRIC_ID_VM_SHMEM_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_SHMEM_RAM_PCT: DiagMetricId
DIAG_METRIC_ID_VM_ANON_PAGES_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_SLAB_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_SLAB_RECLAIMABLE_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_SLAB_UNRECLAIMABLE_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_GH_SLICE_ANON_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_GH_SLICE_FILE_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_GH_SLICE_SHMEM_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_GH_SLICE_SLAB_BYTES: DiagMetricId
DIAG_METRIC_ID_VM_GH_SLICE_ZSWAPPED_BYTES: DiagMetricId

class CpuDiagnostics(_message.Message):
    __slots__: tuple[str, ...] = (
        "cgroup_throttled_periods_pct",
        "cgroup_throttled_units",
        "cpu_attestation_pct",
        "cpu_busy_cores",
        "cpu_ci_jobs_pct",
        "cpu_freq_avg_mhz",
        "cpu_idle_pct",
        "cpu_iowait_pct",
        "cpu_max_core_pct",
        "cpu_on_pct",
        "cpu_steal_pct",
        "cpu_system_other_pct",
        "cpu_system_pct",
        "cpu_temp_max_c",
        "cpu_throttled_pct",
        "cpu_user_pct",
        "procs_blocked",
        "procs_running",
    )
    CPU_ON_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_USER_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_SYSTEM_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_IOWAIT_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_STEAL_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_IDLE_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_THROTTLED_PCT_FIELD_NUMBER: _ClassVar[int]
    CGROUP_THROTTLED_PERIODS_PCT_FIELD_NUMBER: _ClassVar[int]
    CGROUP_THROTTLED_UNITS_FIELD_NUMBER: _ClassVar[int]
    PROCS_RUNNING_FIELD_NUMBER: _ClassVar[int]
    PROCS_BLOCKED_FIELD_NUMBER: _ClassVar[int]
    CPU_CI_JOBS_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_ATTESTATION_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_SYSTEM_OTHER_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_MAX_CORE_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_BUSY_CORES_FIELD_NUMBER: _ClassVar[int]
    CPU_TEMP_MAX_C_FIELD_NUMBER: _ClassVar[int]
    CPU_FREQ_AVG_MHZ_FIELD_NUMBER: _ClassVar[int]
    cpu_on_pct: float
    cpu_user_pct: float
    cpu_system_pct: float
    cpu_iowait_pct: float
    cpu_steal_pct: float
    cpu_idle_pct: float
    cpu_throttled_pct: float
    cgroup_throttled_periods_pct: float
    cgroup_throttled_units: int
    procs_running: int
    procs_blocked: int
    cpu_ci_jobs_pct: float
    cpu_attestation_pct: float
    cpu_system_other_pct: float
    cpu_max_core_pct: float
    cpu_busy_cores: int
    cpu_temp_max_c: float
    cpu_freq_avg_mhz: float
    def __init__(
        self,
        cpu_on_pct: float | None = ...,
        cpu_user_pct: float | None = ...,
        cpu_system_pct: float | None = ...,
        cpu_iowait_pct: float | None = ...,
        cpu_steal_pct: float | None = ...,
        cpu_idle_pct: float | None = ...,
        cpu_throttled_pct: float | None = ...,
        cgroup_throttled_periods_pct: float | None = ...,
        cgroup_throttled_units: int | None = ...,
        procs_running: int | None = ...,
        procs_blocked: int | None = ...,
        cpu_ci_jobs_pct: float | None = ...,
        cpu_attestation_pct: float | None = ...,
        cpu_system_other_pct: float | None = ...,
        cpu_max_core_pct: float | None = ...,
        cpu_busy_cores: int | None = ...,
        cpu_temp_max_c: float | None = ...,
        cpu_freq_avg_mhz: float | None = ...,
    ) -> None: ...

class PsiDiagnostics(_message.Message):
    __slots__: tuple[str, ...] = (
        "cpu_full_pct",
        "cpu_some_pct",
        "io_full_pct",
        "io_some_pct",
        "memory_full_pct",
        "memory_some_pct",
    )
    CPU_SOME_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_FULL_PCT_FIELD_NUMBER: _ClassVar[int]
    IO_SOME_PCT_FIELD_NUMBER: _ClassVar[int]
    IO_FULL_PCT_FIELD_NUMBER: _ClassVar[int]
    MEMORY_SOME_PCT_FIELD_NUMBER: _ClassVar[int]
    MEMORY_FULL_PCT_FIELD_NUMBER: _ClassVar[int]
    cpu_some_pct: float
    cpu_full_pct: float
    io_some_pct: float
    io_full_pct: float
    memory_some_pct: float
    memory_full_pct: float
    def __init__(
        self,
        cpu_some_pct: float | None = ...,
        cpu_full_pct: float | None = ...,
        io_some_pct: float | None = ...,
        io_full_pct: float | None = ...,
        memory_some_pct: float | None = ...,
        memory_full_pct: float | None = ...,
    ) -> None: ...

class PowerPoint(_message.Message):
    __slots__: tuple[str, ...] = ("chassis_power_w", "cpu_power_cap_w", "cpu_power_w")
    CPU_POWER_W_FIELD_NUMBER: _ClassVar[int]
    CPU_POWER_CAP_W_FIELD_NUMBER: _ClassVar[int]
    CHASSIS_POWER_W_FIELD_NUMBER: _ClassVar[int]
    cpu_power_w: float
    cpu_power_cap_w: float
    chassis_power_w: float
    def __init__(
        self,
        cpu_power_w: float | None = ...,
        cpu_power_cap_w: float | None = ...,
        chassis_power_w: float | None = ...,
    ) -> None: ...

class JobCounts(_message.Message):
    __slots__: tuple[str, ...] = ("attestation_running", "ci_running", "total_running")
    CI_RUNNING_FIELD_NUMBER: _ClassVar[int]
    ATTESTATION_RUNNING_FIELD_NUMBER: _ClassVar[int]
    TOTAL_RUNNING_FIELD_NUMBER: _ClassVar[int]
    ci_running: int
    attestation_running: int
    total_running: int
    def __init__(
        self,
        ci_running: int | None = ...,
        attestation_running: int | None = ...,
        total_running: int | None = ...,
    ) -> None: ...

class DiskTotals(_message.Message):
    __slots__: tuple[str, ...] = (
        "discard_await_ms",
        "discard_iops",
        "flush_await_ms",
        "flush_iops",
        "max_queue_depth",
    )
    FLUSH_IOPS_FIELD_NUMBER: _ClassVar[int]
    FLUSH_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_IOPS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    MAX_QUEUE_DEPTH_FIELD_NUMBER: _ClassVar[int]
    flush_iops: float
    flush_await_ms: float
    discard_iops: float
    discard_await_ms: float
    max_queue_depth: float
    def __init__(
        self,
        flush_iops: float | None = ...,
        flush_await_ms: float | None = ...,
        discard_iops: float | None = ...,
        discard_await_ms: float | None = ...,
        max_queue_depth: float | None = ...,
    ) -> None: ...

class VmDiagnostics(_message.Message):
    __slots__: tuple[str, ...] = (
        "allocstall_ps",
        "anon_pages_bytes",
        "compact_stall_ps",
        "dirty_background_limit_bytes",
        "dirty_background_pct",
        "dirty_background_ratio",
        "dirty_bytes",
        "dirty_expire_centisecs",
        "dirty_limit_bytes",
        "dirty_limit_pct",
        "dirty_limit_ram_pct",
        "dirty_mode",
        "dirty_ratio",
        "gh_slice_anon_bytes",
        "gh_slice_file_bytes",
        "gh_slice_shmem_bytes",
        "gh_slice_slab_bytes",
        "gh_slice_zswapped_bytes",
        "pgmajfault_ps",
        "pgscan_direct_ps",
        "pswpin_ps",
        "pswpout_ps",
        "shmem_bytes",
        "shmem_ram_pct",
        "slab_bytes",
        "slab_reclaimable_bytes",
        "slab_unreclaimable_bytes",
        "workingset_refault_file_ps",
        "write_cache_bytes",
        "write_cache_util_pct",
        "write_cancel_pct",
        "writeback_bytes",
        "xfs_syncd_centisecs",
    )
    DIRTY_BYTES_FIELD_NUMBER: _ClassVar[int]
    WRITEBACK_BYTES_FIELD_NUMBER: _ClassVar[int]
    DIRTY_LIMIT_BYTES_FIELD_NUMBER: _ClassVar[int]
    DIRTY_LIMIT_PCT_FIELD_NUMBER: _ClassVar[int]
    DIRTY_BACKGROUND_LIMIT_BYTES_FIELD_NUMBER: _ClassVar[int]
    DIRTY_BACKGROUND_PCT_FIELD_NUMBER: _ClassVar[int]
    WRITE_CACHE_BYTES_FIELD_NUMBER: _ClassVar[int]
    WRITE_CACHE_UTIL_PCT_FIELD_NUMBER: _ClassVar[int]
    DIRTY_LIMIT_RAM_PCT_FIELD_NUMBER: _ClassVar[int]
    WRITE_CANCEL_PCT_FIELD_NUMBER: _ClassVar[int]
    DIRTY_MODE_FIELD_NUMBER: _ClassVar[int]
    DIRTY_RATIO_FIELD_NUMBER: _ClassVar[int]
    DIRTY_BACKGROUND_RATIO_FIELD_NUMBER: _ClassVar[int]
    DIRTY_EXPIRE_CENTISECS_FIELD_NUMBER: _ClassVar[int]
    XFS_SYNCD_CENTISECS_FIELD_NUMBER: _ClassVar[int]
    PSWPIN_PS_FIELD_NUMBER: _ClassVar[int]
    PSWPOUT_PS_FIELD_NUMBER: _ClassVar[int]
    PGMAJFAULT_PS_FIELD_NUMBER: _ClassVar[int]
    COMPACT_STALL_PS_FIELD_NUMBER: _ClassVar[int]
    ALLOCSTALL_PS_FIELD_NUMBER: _ClassVar[int]
    PGSCAN_DIRECT_PS_FIELD_NUMBER: _ClassVar[int]
    WORKINGSET_REFAULT_FILE_PS_FIELD_NUMBER: _ClassVar[int]
    SHMEM_BYTES_FIELD_NUMBER: _ClassVar[int]
    SHMEM_RAM_PCT_FIELD_NUMBER: _ClassVar[int]
    ANON_PAGES_BYTES_FIELD_NUMBER: _ClassVar[int]
    SLAB_BYTES_FIELD_NUMBER: _ClassVar[int]
    SLAB_RECLAIMABLE_BYTES_FIELD_NUMBER: _ClassVar[int]
    SLAB_UNRECLAIMABLE_BYTES_FIELD_NUMBER: _ClassVar[int]
    GH_SLICE_ANON_BYTES_FIELD_NUMBER: _ClassVar[int]
    GH_SLICE_FILE_BYTES_FIELD_NUMBER: _ClassVar[int]
    GH_SLICE_SHMEM_BYTES_FIELD_NUMBER: _ClassVar[int]
    GH_SLICE_SLAB_BYTES_FIELD_NUMBER: _ClassVar[int]
    GH_SLICE_ZSWAPPED_BYTES_FIELD_NUMBER: _ClassVar[int]
    dirty_bytes: int
    writeback_bytes: int
    dirty_limit_bytes: int
    dirty_limit_pct: float
    dirty_background_limit_bytes: int
    dirty_background_pct: float
    write_cache_bytes: int
    write_cache_util_pct: float
    dirty_limit_ram_pct: float
    write_cancel_pct: float
    dirty_mode: DirtyMode
    dirty_ratio: int
    dirty_background_ratio: int
    dirty_expire_centisecs: int
    xfs_syncd_centisecs: int
    pswpin_ps: float
    pswpout_ps: float
    pgmajfault_ps: float
    compact_stall_ps: float
    allocstall_ps: float
    pgscan_direct_ps: float
    workingset_refault_file_ps: float
    shmem_bytes: int
    shmem_ram_pct: float
    anon_pages_bytes: int
    slab_bytes: int
    slab_reclaimable_bytes: int
    slab_unreclaimable_bytes: int
    gh_slice_anon_bytes: int
    gh_slice_file_bytes: int
    gh_slice_shmem_bytes: int
    gh_slice_slab_bytes: int
    gh_slice_zswapped_bytes: int
    def __init__(
        self,
        dirty_bytes: int | None = ...,
        writeback_bytes: int | None = ...,
        dirty_limit_bytes: int | None = ...,
        dirty_limit_pct: float | None = ...,
        dirty_background_limit_bytes: int | None = ...,
        dirty_background_pct: float | None = ...,
        write_cache_bytes: int | None = ...,
        write_cache_util_pct: float | None = ...,
        dirty_limit_ram_pct: float | None = ...,
        write_cancel_pct: float | None = ...,
        dirty_mode: DirtyMode | str | None = ...,
        dirty_ratio: int | None = ...,
        dirty_background_ratio: int | None = ...,
        dirty_expire_centisecs: int | None = ...,
        xfs_syncd_centisecs: int | None = ...,
        pswpin_ps: float | None = ...,
        pswpout_ps: float | None = ...,
        pgmajfault_ps: float | None = ...,
        compact_stall_ps: float | None = ...,
        allocstall_ps: float | None = ...,
        pgscan_direct_ps: float | None = ...,
        workingset_refault_file_ps: float | None = ...,
        shmem_bytes: int | None = ...,
        shmem_ram_pct: float | None = ...,
        anon_pages_bytes: int | None = ...,
        slab_bytes: int | None = ...,
        slab_reclaimable_bytes: int | None = ...,
        slab_unreclaimable_bytes: int | None = ...,
        gh_slice_anon_bytes: int | None = ...,
        gh_slice_file_bytes: int | None = ...,
        gh_slice_shmem_bytes: int | None = ...,
        gh_slice_slab_bytes: int | None = ...,
        gh_slice_zswapped_bytes: int | None = ...,
    ) -> None: ...

class IoStallAverages(_message.Message):
    __slots__: tuple[str, ...] = (
        "btrfs_meta_rsv",
        "btrfs_tx_commit",
        "direct_io_writeback",
        "discard_trim",
        "fsync",
        "other",
        "page_fault_read",
        "syncfs",
        "wbt_throttle",
        "xfs_meta_log",
    )
    FSYNC_FIELD_NUMBER: _ClassVar[int]
    SYNCFS_FIELD_NUMBER: _ClassVar[int]
    BTRFS_TX_COMMIT_FIELD_NUMBER: _ClassVar[int]
    BTRFS_META_RSV_FIELD_NUMBER: _ClassVar[int]
    XFS_META_LOG_FIELD_NUMBER: _ClassVar[int]
    WBT_THROTTLE_FIELD_NUMBER: _ClassVar[int]
    DISCARD_TRIM_FIELD_NUMBER: _ClassVar[int]
    DIRECT_IO_WRITEBACK_FIELD_NUMBER: _ClassVar[int]
    PAGE_FAULT_READ_FIELD_NUMBER: _ClassVar[int]
    OTHER_FIELD_NUMBER: _ClassVar[int]
    fsync: float
    syncfs: float
    btrfs_tx_commit: float
    btrfs_meta_rsv: float
    xfs_meta_log: float
    wbt_throttle: float
    discard_trim: float
    direct_io_writeback: float
    page_fault_read: float
    other: float
    def __init__(
        self,
        fsync: float | None = ...,
        syncfs: float | None = ...,
        btrfs_tx_commit: float | None = ...,
        btrfs_meta_rsv: float | None = ...,
        xfs_meta_log: float | None = ...,
        wbt_throttle: float | None = ...,
        discard_trim: float | None = ...,
        direct_io_writeback: float | None = ...,
        page_fault_read: float | None = ...,
        other: float | None = ...,
    ) -> None: ...

class IoStallOffender(_message.Message):
    __slots__: tuple[str, ...] = (
        "category",
        "comm",
        "d_threads_avg",
        "o_direct_fds",
        "o_sync_fds",
        "write_bps",
    )
    COMM_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    D_THREADS_AVG_FIELD_NUMBER: _ClassVar[int]
    O_DIRECT_FDS_FIELD_NUMBER: _ClassVar[int]
    O_SYNC_FDS_FIELD_NUMBER: _ClassVar[int]
    WRITE_BPS_FIELD_NUMBER: _ClassVar[int]
    comm: str
    category: IoStallCategory
    d_threads_avg: float
    o_direct_fds: int
    o_sync_fds: int
    write_bps: float
    def __init__(
        self,
        comm: str | None = ...,
        category: IoStallCategory | str | None = ...,
        d_threads_avg: float | None = ...,
        o_direct_fds: int | None = ...,
        o_sync_fds: int | None = ...,
        write_bps: float | None = ...,
    ) -> None: ...

class IoStallDiagnostics(_message.Message):
    __slots__: tuple[str, ...] = (
        "categories",
        "d_threads_avg",
        "d_threads_max",
        "samples",
        "source",
        "top_offenders",
    )
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    SAMPLES_FIELD_NUMBER: _ClassVar[int]
    D_THREADS_AVG_FIELD_NUMBER: _ClassVar[int]
    D_THREADS_MAX_FIELD_NUMBER: _ClassVar[int]
    CATEGORIES_FIELD_NUMBER: _ClassVar[int]
    TOP_OFFENDERS_FIELD_NUMBER: _ClassVar[int]
    source: IoStallSource
    samples: int
    d_threads_avg: float
    d_threads_max: int
    categories: IoStallAverages
    top_offenders: _containers.RepeatedCompositeFieldContainer[IoStallOffender]
    def __init__(
        self,
        source: IoStallSource | str | None = ...,
        samples: int | None = ...,
        d_threads_avg: float | None = ...,
        d_threads_max: int | None = ...,
        categories: IoStallAverages | _Mapping[str, object] | None = ...,
        top_offenders: _Iterable[IoStallOffender | _Mapping[str, object]] | None = ...,
    ) -> None: ...

class StackStallCounts(_message.Message):
    __slots__: tuple[str, ...] = ("direct_io", "fsync", "journal", "other", "writeback")
    FSYNC_FIELD_NUMBER: _ClassVar[int]
    DIRECT_IO_FIELD_NUMBER: _ClassVar[int]
    WRITEBACK_FIELD_NUMBER: _ClassVar[int]
    JOURNAL_FIELD_NUMBER: _ClassVar[int]
    OTHER_FIELD_NUMBER: _ClassVar[int]
    fsync: int
    direct_io: int
    writeback: int
    journal: int
    other: int
    def __init__(
        self,
        fsync: int | None = ...,
        direct_io: int | None = ...,
        writeback: int | None = ...,
        journal: int | None = ...,
        other: int | None = ...,
    ) -> None: ...

class CgroupStackStall(_message.Message):
    __slots__: tuple[str, ...] = ("categories", "cgroup_id", "name")
    CGROUP_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    CATEGORIES_FIELD_NUMBER: _ClassVar[int]
    cgroup_id: int
    name: str
    categories: StackStallCounts
    def __init__(
        self,
        cgroup_id: int | None = ...,
        name: str | None = ...,
        categories: StackStallCounts | _Mapping[str, object] | None = ...,
    ) -> None: ...

class StackStallDiagnostics(_message.Message):
    __slots__: tuple[str, ...] = ("categories", "cgroups", "source")
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    CATEGORIES_FIELD_NUMBER: _ClassVar[int]
    CGROUPS_FIELD_NUMBER: _ClassVar[int]
    source: StackStallSource
    categories: StackStallCounts
    cgroups: _containers.RepeatedCompositeFieldContainer[CgroupStackStall]
    def __init__(
        self,
        source: StackStallSource | str | None = ...,
        categories: StackStallCounts | _Mapping[str, object] | None = ...,
        cgroups: _Iterable[CgroupStackStall | _Mapping[str, object]] | None = ...,
    ) -> None: ...

class DiskPoint(_message.Message):
    __slots__: tuple[str, ...] = (
        "await_ms",
        "busy_pct",
        "device",
        "discard_await_ms",
        "discard_bps",
        "discard_iops",
        "flush_await_ms",
        "flush_iops",
        "in_flight",
        "is_virtual",
        "queue_depth",
        "read_await_ms",
        "read_bps",
        "read_iops",
        "write_await_ms",
        "write_bps",
        "write_iops",
    )
    DEVICE_FIELD_NUMBER: _ClassVar[int]
    BUSY_PCT_FIELD_NUMBER: _ClassVar[int]
    QUEUE_DEPTH_FIELD_NUMBER: _ClassVar[int]
    AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    READ_BPS_FIELD_NUMBER: _ClassVar[int]
    WRITE_BPS_FIELD_NUMBER: _ClassVar[int]
    READ_IOPS_FIELD_NUMBER: _ClassVar[int]
    WRITE_IOPS_FIELD_NUMBER: _ClassVar[int]
    READ_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    WRITE_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    FLUSH_IOPS_FIELD_NUMBER: _ClassVar[int]
    FLUSH_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_IOPS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_BPS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    IN_FLIGHT_FIELD_NUMBER: _ClassVar[int]
    IS_VIRTUAL_FIELD_NUMBER: _ClassVar[int]
    device: str
    busy_pct: float
    queue_depth: float
    await_ms: float
    read_bps: float
    write_bps: float
    read_iops: float
    write_iops: float
    read_await_ms: float
    write_await_ms: float
    flush_iops: float
    flush_await_ms: float
    discard_iops: float
    discard_bps: float
    discard_await_ms: float
    in_flight: int
    is_virtual: bool
    def __init__(
        self,
        device: str | None = ...,
        busy_pct: float | None = ...,
        queue_depth: float | None = ...,
        await_ms: float | None = ...,
        read_bps: float | None = ...,
        write_bps: float | None = ...,
        read_iops: float | None = ...,
        write_iops: float | None = ...,
        read_await_ms: float | None = ...,
        write_await_ms: float | None = ...,
        flush_iops: float | None = ...,
        flush_await_ms: float | None = ...,
        discard_iops: float | None = ...,
        discard_bps: float | None = ...,
        discard_await_ms: float | None = ...,
        in_flight: int | None = ...,
        is_virtual: bool | None = ...,
    ) -> None: ...

class NetworkResourcePoint(_message.Message):
    __slots__: tuple[str, ...] = ("cached_bps", "requests", "resource", "rx_bps", "source")
    RESOURCE_FIELD_NUMBER: _ClassVar[int]
    RX_BPS_FIELD_NUMBER: _ClassVar[int]
    CACHED_BPS_FIELD_NUMBER: _ClassVar[int]
    REQUESTS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    resource: str
    rx_bps: float
    cached_bps: float
    requests: int
    source: NetworkResourceSource
    def __init__(
        self,
        resource: str | None = ...,
        rx_bps: float | None = ...,
        cached_bps: float | None = ...,
        requests: int | None = ...,
        source: NetworkResourceSource | str | None = ...,
    ) -> None: ...

class NetworkResourceList(_message.Message):
    __slots__: tuple[str, ...] = ("resources",)
    RESOURCES_FIELD_NUMBER: _ClassVar[int]
    resources: _containers.RepeatedCompositeFieldContainer[NetworkResourcePoint]
    def __init__(
        self, resources: _Iterable[NetworkResourcePoint | _Mapping[str, object]] | None = ...
    ) -> None: ...

class Diagnostics(_message.Message):
    __slots__: tuple[str, ...] = (
        "cpu",
        "disk",
        "disks",
        "io_stalls",
        "jobs",
        "net_resources",
        "power",
        "psi",
        "stack_stalls",
        "vm",
    )
    CPU_FIELD_NUMBER: _ClassVar[int]
    PSI_FIELD_NUMBER: _ClassVar[int]
    POWER_FIELD_NUMBER: _ClassVar[int]
    JOBS_FIELD_NUMBER: _ClassVar[int]
    DISK_FIELD_NUMBER: _ClassVar[int]
    VM_FIELD_NUMBER: _ClassVar[int]
    IO_STALLS_FIELD_NUMBER: _ClassVar[int]
    STACK_STALLS_FIELD_NUMBER: _ClassVar[int]
    DISKS_FIELD_NUMBER: _ClassVar[int]
    NET_RESOURCES_FIELD_NUMBER: _ClassVar[int]
    cpu: CpuDiagnostics
    psi: PsiDiagnostics
    power: PowerPoint
    jobs: JobCounts
    disk: DiskTotals
    vm: VmDiagnostics
    io_stalls: IoStallDiagnostics
    stack_stalls: StackStallDiagnostics
    disks: _containers.RepeatedCompositeFieldContainer[DiskPoint]
    net_resources: NetworkResourceList
    def __init__(
        self,
        cpu: CpuDiagnostics | _Mapping[str, object] | None = ...,
        psi: PsiDiagnostics | _Mapping[str, object] | None = ...,
        power: PowerPoint | _Mapping[str, object] | None = ...,
        jobs: JobCounts | _Mapping[str, object] | None = ...,
        disk: DiskTotals | _Mapping[str, object] | None = ...,
        vm: VmDiagnostics | _Mapping[str, object] | None = ...,
        io_stalls: IoStallDiagnostics | _Mapping[str, object] | None = ...,
        stack_stalls: StackStallDiagnostics | _Mapping[str, object] | None = ...,
        disks: _Iterable[DiskPoint | _Mapping[str, object]] | None = ...,
        net_resources: NetworkResourceList | _Mapping[str, object] | None = ...,
    ) -> None: ...

class SamplePoint(_message.Message):
    __slots__: tuple[str, ...] = (
        "cpu_count",
        "cpu_pct",
        "diagnostics",
        "disk_read_bps",
        "disk_write_bps",
        "gh_jobs_running",
        "gh_jobs_updated_at",
        "gh_runner_slots",
        "gh_runner_slots_updated_at",
        "load1",
        "load5",
        "load15",
        "mem_total_bytes",
        "mem_used_bytes",
        "net_rx_bps",
        "net_tx_bps",
        "swap_total_bytes",
        "swap_used_bytes",
        "ts_ms",
        "uptime_s",
    )
    TS_MS_FIELD_NUMBER: _ClassVar[int]
    CPU_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_COUNT_FIELD_NUMBER: _ClassVar[int]
    LOAD1_FIELD_NUMBER: _ClassVar[int]
    LOAD5_FIELD_NUMBER: _ClassVar[int]
    LOAD15_FIELD_NUMBER: _ClassVar[int]
    MEM_TOTAL_BYTES_FIELD_NUMBER: _ClassVar[int]
    MEM_USED_BYTES_FIELD_NUMBER: _ClassVar[int]
    SWAP_TOTAL_BYTES_FIELD_NUMBER: _ClassVar[int]
    SWAP_USED_BYTES_FIELD_NUMBER: _ClassVar[int]
    NET_RX_BPS_FIELD_NUMBER: _ClassVar[int]
    NET_TX_BPS_FIELD_NUMBER: _ClassVar[int]
    DISK_READ_BPS_FIELD_NUMBER: _ClassVar[int]
    DISK_WRITE_BPS_FIELD_NUMBER: _ClassVar[int]
    UPTIME_S_FIELD_NUMBER: _ClassVar[int]
    DIAGNOSTICS_FIELD_NUMBER: _ClassVar[int]
    GH_RUNNER_SLOTS_FIELD_NUMBER: _ClassVar[int]
    GH_RUNNER_SLOTS_UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    GH_JOBS_RUNNING_FIELD_NUMBER: _ClassVar[int]
    GH_JOBS_UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    ts_ms: int
    cpu_pct: float
    cpu_count: int
    load1: float
    load5: float
    load15: float
    mem_total_bytes: int
    mem_used_bytes: int
    swap_total_bytes: int
    swap_used_bytes: int
    net_rx_bps: float
    net_tx_bps: float
    disk_read_bps: float
    disk_write_bps: float
    uptime_s: float
    diagnostics: Diagnostics
    gh_runner_slots: int
    gh_runner_slots_updated_at: float
    gh_jobs_running: int
    gh_jobs_updated_at: float
    def __init__(
        self,
        ts_ms: int | None = ...,
        cpu_pct: float | None = ...,
        cpu_count: int | None = ...,
        load1: float | None = ...,
        load5: float | None = ...,
        load15: float | None = ...,
        mem_total_bytes: int | None = ...,
        mem_used_bytes: int | None = ...,
        swap_total_bytes: int | None = ...,
        swap_used_bytes: int | None = ...,
        net_rx_bps: float | None = ...,
        net_tx_bps: float | None = ...,
        disk_read_bps: float | None = ...,
        disk_write_bps: float | None = ...,
        uptime_s: float | None = ...,
        diagnostics: Diagnostics | _Mapping[str, object] | None = ...,
        gh_runner_slots: int | None = ...,
        gh_runner_slots_updated_at: float | None = ...,
        gh_jobs_running: int | None = ...,
        gh_jobs_updated_at: float | None = ...,
    ) -> None: ...

class PowerStatus(_message.Message):
    __slots__: tuple[str, ...] = (
        "avg_freq_mhz",
        "boost_enabled",
        "c_states_enabled",
        "cap_utilization_pct",
        "chassis_cap_w",
        "chassis_power_w",
        "circuit_max_continuous_w",
        "circuit_name",
        "cpu_baseline_tdp_w",
        "cpu_cap_w",
        "cpu_power_w",
        "cpu_short_term_cap_w",
        "governor",
        "observed_at",
        "policy_drift",
        "profile",
        "socket_watts",
        "tdp_reduction_pct",
    )
    OBSERVED_AT_FIELD_NUMBER: _ClassVar[int]
    PROFILE_FIELD_NUMBER: _ClassVar[int]
    CPU_POWER_W_FIELD_NUMBER: _ClassVar[int]
    CPU_CAP_W_FIELD_NUMBER: _ClassVar[int]
    CPU_SHORT_TERM_CAP_W_FIELD_NUMBER: _ClassVar[int]
    CPU_BASELINE_TDP_W_FIELD_NUMBER: _ClassVar[int]
    CHASSIS_POWER_W_FIELD_NUMBER: _ClassVar[int]
    CHASSIS_CAP_W_FIELD_NUMBER: _ClassVar[int]
    CIRCUIT_NAME_FIELD_NUMBER: _ClassVar[int]
    CIRCUIT_MAX_CONTINUOUS_W_FIELD_NUMBER: _ClassVar[int]
    SOCKET_WATTS_FIELD_NUMBER: _ClassVar[int]
    AVG_FREQ_MHZ_FIELD_NUMBER: _ClassVar[int]
    GOVERNOR_FIELD_NUMBER: _ClassVar[int]
    BOOST_ENABLED_FIELD_NUMBER: _ClassVar[int]
    C_STATES_ENABLED_FIELD_NUMBER: _ClassVar[int]
    CAP_UTILIZATION_PCT_FIELD_NUMBER: _ClassVar[int]
    TDP_REDUCTION_PCT_FIELD_NUMBER: _ClassVar[int]
    POLICY_DRIFT_FIELD_NUMBER: _ClassVar[int]
    observed_at: float
    profile: PowerProfile
    cpu_power_w: float
    cpu_cap_w: float
    cpu_short_term_cap_w: float
    cpu_baseline_tdp_w: float
    chassis_power_w: float
    chassis_cap_w: float
    circuit_name: str
    circuit_max_continuous_w: float
    socket_watts: _containers.RepeatedScalarFieldContainer[float]
    avg_freq_mhz: float
    governor: str
    boost_enabled: bool
    c_states_enabled: bool
    cap_utilization_pct: float
    tdp_reduction_pct: float
    policy_drift: bool
    def __init__(
        self,
        observed_at: float | None = ...,
        profile: PowerProfile | str | None = ...,
        cpu_power_w: float | None = ...,
        cpu_cap_w: float | None = ...,
        cpu_short_term_cap_w: float | None = ...,
        cpu_baseline_tdp_w: float | None = ...,
        chassis_power_w: float | None = ...,
        chassis_cap_w: float | None = ...,
        circuit_name: str | None = ...,
        circuit_max_continuous_w: float | None = ...,
        socket_watts: _Iterable[float] | None = ...,
        avg_freq_mhz: float | None = ...,
        governor: str | None = ...,
        boost_enabled: bool | None = ...,
        c_states_enabled: bool | None = ...,
        cap_utilization_pct: float | None = ...,
        tdp_reduction_pct: float | None = ...,
        policy_drift: bool | None = ...,
    ) -> None: ...

class RunnerLane(_message.Message):
    __slots__: tuple[str, ...] = ("busy", "max_slots", "name", "seed_compile_s", "seed_mode")
    NAME_FIELD_NUMBER: _ClassVar[int]
    MAX_SLOTS_FIELD_NUMBER: _ClassVar[int]
    BUSY_FIELD_NUMBER: _ClassVar[int]
    SEED_MODE_FIELD_NUMBER: _ClassVar[int]
    SEED_COMPILE_S_FIELD_NUMBER: _ClassVar[int]
    name: str
    max_slots: int
    busy: int
    seed_mode: SeedMode
    seed_compile_s: int
    def __init__(
        self,
        name: str | None = ...,
        max_slots: int | None = ...,
        busy: int | None = ...,
        seed_mode: SeedMode | str | None = ...,
        seed_compile_s: int | None = ...,
    ) -> None: ...

class RunnerLaneList(_message.Message):
    __slots__: tuple[str, ...] = ("lanes",)
    LANES_FIELD_NUMBER: _ClassVar[int]
    lanes: _containers.RepeatedCompositeFieldContainer[RunnerLane]
    def __init__(
        self, lanes: _Iterable[RunnerLane | _Mapping[str, object]] | None = ...
    ) -> None: ...

class PowerStatusBlock(_message.Message):
    __slots__: tuple[str, ...] = ("content_hash", "status")
    CONTENT_HASH_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    content_hash: int
    status: PowerStatus
    def __init__(
        self,
        content_hash: int | None = ...,
        status: PowerStatus | _Mapping[str, object] | None = ...,
    ) -> None: ...

class RunnerLanesBlock(_message.Message):
    __slots__: tuple[str, ...] = ("content_hash", "lanes")
    CONTENT_HASH_FIELD_NUMBER: _ClassVar[int]
    LANES_FIELD_NUMBER: _ClassVar[int]
    content_hash: int
    lanes: RunnerLaneList
    def __init__(
        self,
        content_hash: int | None = ...,
        lanes: RunnerLaneList | _Mapping[str, object] | None = ...,
    ) -> None: ...

class ColdJsonBlock(_message.Message):
    __slots__: tuple[str, ...] = ("content_hash", "json")
    CONTENT_HASH_FIELD_NUMBER: _ClassVar[int]
    JSON_FIELD_NUMBER: _ClassVar[int]
    content_hash: int
    json: bytes
    def __init__(self, content_hash: int | None = ..., json: bytes | None = ...) -> None: ...

class IngestEnvelope(_message.Message):
    __slots__: tuple[str, ...] = (
        "admin_jobs",
        "attestation",
        "btrfs_layers",
        "deploy_mode",
        "deploy_status",
        "disk_janitor",
        "dispatcher_telemetry",
        "fleet",
        "gh_lanes",
        "hardware_hash",
        "hardware_json",
        "janitor",
        "mem_guard",
        "power_status",
        "ram_layer",
        "sample",
    )
    SAMPLE_FIELD_NUMBER: _ClassVar[int]
    HARDWARE_HASH_FIELD_NUMBER: _ClassVar[int]
    HARDWARE_JSON_FIELD_NUMBER: _ClassVar[int]
    POWER_STATUS_FIELD_NUMBER: _ClassVar[int]
    GH_LANES_FIELD_NUMBER: _ClassVar[int]
    ATTESTATION_FIELD_NUMBER: _ClassVar[int]
    ADMIN_JOBS_FIELD_NUMBER: _ClassVar[int]
    FLEET_FIELD_NUMBER: _ClassVar[int]
    BTRFS_LAYERS_FIELD_NUMBER: _ClassVar[int]
    DISK_JANITOR_FIELD_NUMBER: _ClassVar[int]
    DEPLOY_MODE_FIELD_NUMBER: _ClassVar[int]
    DEPLOY_STATUS_FIELD_NUMBER: _ClassVar[int]
    DISPATCHER_TELEMETRY_FIELD_NUMBER: _ClassVar[int]
    RAM_LAYER_FIELD_NUMBER: _ClassVar[int]
    JANITOR_FIELD_NUMBER: _ClassVar[int]
    MEM_GUARD_FIELD_NUMBER: _ClassVar[int]
    sample: SamplePoint
    hardware_hash: int
    hardware_json: bytes
    power_status: PowerStatusBlock
    gh_lanes: RunnerLanesBlock
    attestation: ColdJsonBlock
    admin_jobs: ColdJsonBlock
    fleet: ColdJsonBlock
    btrfs_layers: ColdJsonBlock
    disk_janitor: ColdJsonBlock
    deploy_mode: ColdJsonBlock
    deploy_status: ColdJsonBlock
    dispatcher_telemetry: ColdJsonBlock
    ram_layer: ColdJsonBlock
    janitor: ColdJsonBlock
    mem_guard: ColdJsonBlock
    def __init__(
        self,
        sample: SamplePoint | _Mapping[str, object] | None = ...,
        hardware_hash: int | None = ...,
        hardware_json: bytes | None = ...,
        power_status: PowerStatusBlock | _Mapping[str, object] | None = ...,
        gh_lanes: RunnerLanesBlock | _Mapping[str, object] | None = ...,
        attestation: ColdJsonBlock | _Mapping[str, object] | None = ...,
        admin_jobs: ColdJsonBlock | _Mapping[str, object] | None = ...,
        fleet: ColdJsonBlock | _Mapping[str, object] | None = ...,
        btrfs_layers: ColdJsonBlock | _Mapping[str, object] | None = ...,
        disk_janitor: ColdJsonBlock | _Mapping[str, object] | None = ...,
        deploy_mode: ColdJsonBlock | _Mapping[str, object] | None = ...,
        deploy_status: ColdJsonBlock | _Mapping[str, object] | None = ...,
        dispatcher_telemetry: ColdJsonBlock | _Mapping[str, object] | None = ...,
        ram_layer: ColdJsonBlock | _Mapping[str, object] | None = ...,
        janitor: ColdJsonBlock | _Mapping[str, object] | None = ...,
        mem_guard: ColdJsonBlock | _Mapping[str, object] | None = ...,
    ) -> None: ...

class SampleDelta(_message.Message):
    __slots__: tuple[str, ...] = ("host_id", "sample")
    HOST_ID_FIELD_NUMBER: _ClassVar[int]
    SAMPLE_FIELD_NUMBER: _ClassVar[int]
    host_id: str
    sample: SamplePoint
    def __init__(
        self, host_id: str | None = ..., sample: SamplePoint | _Mapping[str, object] | None = ...
    ) -> None: ...

class HostColdStateDelta(_message.Message):
    __slots__: tuple[str, ...] = ("gh_lanes", "host_id", "json_blocks", "power", "schedule_state")
    class JsonBlocksEntry(_message.Message):
        __slots__: tuple[str, ...] = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: bytes
        def __init__(self, key: str | None = ..., value: bytes | None = ...) -> None: ...

    HOST_ID_FIELD_NUMBER: _ClassVar[int]
    POWER_FIELD_NUMBER: _ClassVar[int]
    GH_LANES_FIELD_NUMBER: _ClassVar[int]
    SCHEDULE_STATE_FIELD_NUMBER: _ClassVar[int]
    JSON_BLOCKS_FIELD_NUMBER: _ClassVar[int]
    host_id: str
    power: PowerStatus
    gh_lanes: RunnerLaneList
    schedule_state: ScheduleState
    json_blocks: _containers.ScalarMap[str, bytes]
    def __init__(
        self,
        host_id: str | None = ...,
        power: PowerStatus | _Mapping[str, object] | None = ...,
        gh_lanes: RunnerLaneList | _Mapping[str, object] | None = ...,
        schedule_state: ScheduleState | str | None = ...,
        json_blocks: _Mapping[str, bytes] | None = ...,
    ) -> None: ...

class GitOpsPing(_message.Message):
    __slots__: tuple[str, ...] = ("revision",)
    REVISION_FIELD_NUMBER: _ClassVar[int]
    revision: int
    def __init__(self, revision: int | None = ...) -> None: ...

class StreamFrame(_message.Message):
    __slots__: tuple[str, ...] = ("build_id", "cold_state", "git_ops", "sample", "seq")
    SEQ_FIELD_NUMBER: _ClassVar[int]
    SAMPLE_FIELD_NUMBER: _ClassVar[int]
    COLD_STATE_FIELD_NUMBER: _ClassVar[int]
    GIT_OPS_FIELD_NUMBER: _ClassVar[int]
    BUILD_ID_FIELD_NUMBER: _ClassVar[int]
    seq: int
    sample: SampleDelta
    cold_state: HostColdStateDelta
    git_ops: GitOpsPing
    build_id: str
    def __init__(
        self,
        seq: int | None = ...,
        sample: SampleDelta | _Mapping[str, object] | None = ...,
        cold_state: HostColdStateDelta | _Mapping[str, object] | None = ...,
        git_ops: GitOpsPing | _Mapping[str, object] | None = ...,
        build_id: str | None = ...,
    ) -> None: ...

class FloatColumn(_message.Message):
    __slots__: tuple[str, ...] = ("values",)
    VALUES_FIELD_NUMBER: _ClassVar[int]
    values: _containers.RepeatedScalarFieldContainer[float]
    def __init__(self, values: _Iterable[float] | None = ...) -> None: ...

class DeviceColumnSeries(_message.Message):
    __slots__: tuple[str, ...] = (
        "await_ms",
        "busy_pct",
        "device",
        "discard_await_ms",
        "discard_bps",
        "discard_iops",
        "flush_await_ms",
        "flush_iops",
        "in_flight",
        "is_virtual",
        "queue_depth",
        "read_await_ms",
        "read_bps",
        "read_iops",
        "write_await_ms",
        "write_bps",
        "write_iops",
    )
    DEVICE_FIELD_NUMBER: _ClassVar[int]
    BUSY_PCT_FIELD_NUMBER: _ClassVar[int]
    QUEUE_DEPTH_FIELD_NUMBER: _ClassVar[int]
    AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    READ_BPS_FIELD_NUMBER: _ClassVar[int]
    WRITE_BPS_FIELD_NUMBER: _ClassVar[int]
    READ_IOPS_FIELD_NUMBER: _ClassVar[int]
    WRITE_IOPS_FIELD_NUMBER: _ClassVar[int]
    READ_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    WRITE_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    FLUSH_IOPS_FIELD_NUMBER: _ClassVar[int]
    FLUSH_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_IOPS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_BPS_FIELD_NUMBER: _ClassVar[int]
    DISCARD_AWAIT_MS_FIELD_NUMBER: _ClassVar[int]
    IN_FLIGHT_FIELD_NUMBER: _ClassVar[int]
    IS_VIRTUAL_FIELD_NUMBER: _ClassVar[int]
    device: int
    busy_pct: _containers.RepeatedScalarFieldContainer[float]
    queue_depth: _containers.RepeatedScalarFieldContainer[float]
    await_ms: _containers.RepeatedScalarFieldContainer[float]
    read_bps: _containers.RepeatedScalarFieldContainer[float]
    write_bps: _containers.RepeatedScalarFieldContainer[float]
    read_iops: _containers.RepeatedScalarFieldContainer[float]
    write_iops: _containers.RepeatedScalarFieldContainer[float]
    read_await_ms: _containers.RepeatedScalarFieldContainer[float]
    write_await_ms: _containers.RepeatedScalarFieldContainer[float]
    flush_iops: _containers.RepeatedScalarFieldContainer[float]
    flush_await_ms: _containers.RepeatedScalarFieldContainer[float]
    discard_iops: _containers.RepeatedScalarFieldContainer[float]
    discard_bps: _containers.RepeatedScalarFieldContainer[float]
    discard_await_ms: _containers.RepeatedScalarFieldContainer[float]
    in_flight: _containers.RepeatedScalarFieldContainer[float]
    is_virtual: bool
    def __init__(
        self,
        device: int | None = ...,
        busy_pct: _Iterable[float] | None = ...,
        queue_depth: _Iterable[float] | None = ...,
        await_ms: _Iterable[float] | None = ...,
        read_bps: _Iterable[float] | None = ...,
        write_bps: _Iterable[float] | None = ...,
        read_iops: _Iterable[float] | None = ...,
        write_iops: _Iterable[float] | None = ...,
        read_await_ms: _Iterable[float] | None = ...,
        write_await_ms: _Iterable[float] | None = ...,
        flush_iops: _Iterable[float] | None = ...,
        flush_await_ms: _Iterable[float] | None = ...,
        discard_iops: _Iterable[float] | None = ...,
        discard_bps: _Iterable[float] | None = ...,
        discard_await_ms: _Iterable[float] | None = ...,
        in_flight: _Iterable[float] | None = ...,
        is_virtual: bool | None = ...,
    ) -> None: ...

class SparseStallSample(_message.Message):
    __slots__: tuple[str, ...] = ("index", "io_stalls", "stack_stalls")
    INDEX_FIELD_NUMBER: _ClassVar[int]
    IO_STALLS_FIELD_NUMBER: _ClassVar[int]
    STACK_STALLS_FIELD_NUMBER: _ClassVar[int]
    index: int
    io_stalls: IoStallDiagnostics
    stack_stalls: StackStallDiagnostics
    def __init__(
        self,
        index: int | None = ...,
        io_stalls: IoStallDiagnostics | _Mapping[str, object] | None = ...,
        stack_stalls: StackStallDiagnostics | _Mapping[str, object] | None = ...,
    ) -> None: ...

class SparseNetResource(_message.Message):
    __slots__: tuple[str, ...] = ("cached_bps", "requests", "resource", "rx_bps", "source")
    RESOURCE_FIELD_NUMBER: _ClassVar[int]
    RX_BPS_FIELD_NUMBER: _ClassVar[int]
    CACHED_BPS_FIELD_NUMBER: _ClassVar[int]
    REQUESTS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    resource: int
    rx_bps: float
    cached_bps: float
    requests: int
    source: NetworkResourceSource
    def __init__(
        self,
        resource: int | None = ...,
        rx_bps: float | None = ...,
        cached_bps: float | None = ...,
        requests: int | None = ...,
        source: NetworkResourceSource | str | None = ...,
    ) -> None: ...

class SparseNetSample(_message.Message):
    __slots__: tuple[str, ...] = ("index", "resources")
    INDEX_FIELD_NUMBER: _ClassVar[int]
    RESOURCES_FIELD_NUMBER: _ClassVar[int]
    index: int
    resources: _containers.RepeatedCompositeFieldContainer[SparseNetResource]
    def __init__(
        self,
        index: int | None = ...,
        resources: _Iterable[SparseNetResource | _Mapping[str, object]] | None = ...,
    ) -> None: ...

class HostColumnSeries(_message.Message):
    __slots__: tuple[str, ...] = (
        "base_ts_ms",
        "cpu_count",
        "cpu_pct",
        "devices",
        "diag_columns",
        "disk_read_bps",
        "disk_write_bps",
        "host",
        "load1",
        "load5",
        "load15",
        "mem_total_bytes",
        "mem_used_bytes",
        "net",
        "net_rx_bps",
        "net_tx_bps",
        "stalls",
        "swap_total_bytes",
        "swap_used_bytes",
        "ts_delta_ms",
        "uptime_s",
    )
    class DiagColumnsEntry(_message.Message):
        __slots__: tuple[str, ...] = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: int
        value: FloatColumn
        def __init__(
            self, key: int | None = ..., value: FloatColumn | _Mapping[str, object] | None = ...
        ) -> None: ...

    HOST_FIELD_NUMBER: _ClassVar[int]
    BASE_TS_MS_FIELD_NUMBER: _ClassVar[int]
    TS_DELTA_MS_FIELD_NUMBER: _ClassVar[int]
    CPU_PCT_FIELD_NUMBER: _ClassVar[int]
    CPU_COUNT_FIELD_NUMBER: _ClassVar[int]
    LOAD1_FIELD_NUMBER: _ClassVar[int]
    LOAD5_FIELD_NUMBER: _ClassVar[int]
    LOAD15_FIELD_NUMBER: _ClassVar[int]
    MEM_TOTAL_BYTES_FIELD_NUMBER: _ClassVar[int]
    MEM_USED_BYTES_FIELD_NUMBER: _ClassVar[int]
    SWAP_TOTAL_BYTES_FIELD_NUMBER: _ClassVar[int]
    SWAP_USED_BYTES_FIELD_NUMBER: _ClassVar[int]
    NET_RX_BPS_FIELD_NUMBER: _ClassVar[int]
    NET_TX_BPS_FIELD_NUMBER: _ClassVar[int]
    DISK_READ_BPS_FIELD_NUMBER: _ClassVar[int]
    DISK_WRITE_BPS_FIELD_NUMBER: _ClassVar[int]
    UPTIME_S_FIELD_NUMBER: _ClassVar[int]
    DIAG_COLUMNS_FIELD_NUMBER: _ClassVar[int]
    DEVICES_FIELD_NUMBER: _ClassVar[int]
    STALLS_FIELD_NUMBER: _ClassVar[int]
    NET_FIELD_NUMBER: _ClassVar[int]
    host: int
    base_ts_ms: int
    ts_delta_ms: _containers.RepeatedScalarFieldContainer[int]
    cpu_pct: _containers.RepeatedScalarFieldContainer[float]
    cpu_count: _containers.RepeatedScalarFieldContainer[int]
    load1: _containers.RepeatedScalarFieldContainer[float]
    load5: _containers.RepeatedScalarFieldContainer[float]
    load15: _containers.RepeatedScalarFieldContainer[float]
    mem_total_bytes: _containers.RepeatedScalarFieldContainer[int]
    mem_used_bytes: _containers.RepeatedScalarFieldContainer[int]
    swap_total_bytes: _containers.RepeatedScalarFieldContainer[int]
    swap_used_bytes: _containers.RepeatedScalarFieldContainer[int]
    net_rx_bps: _containers.RepeatedScalarFieldContainer[float]
    net_tx_bps: _containers.RepeatedScalarFieldContainer[float]
    disk_read_bps: _containers.RepeatedScalarFieldContainer[float]
    disk_write_bps: _containers.RepeatedScalarFieldContainer[float]
    uptime_s: _containers.RepeatedScalarFieldContainer[float]
    diag_columns: _containers.MessageMap[int, FloatColumn]
    devices: _containers.RepeatedCompositeFieldContainer[DeviceColumnSeries]
    stalls: _containers.RepeatedCompositeFieldContainer[SparseStallSample]
    net: _containers.RepeatedCompositeFieldContainer[SparseNetSample]
    def __init__(
        self,
        host: int | None = ...,
        base_ts_ms: int | None = ...,
        ts_delta_ms: _Iterable[int] | None = ...,
        cpu_pct: _Iterable[float] | None = ...,
        cpu_count: _Iterable[int] | None = ...,
        load1: _Iterable[float] | None = ...,
        load5: _Iterable[float] | None = ...,
        load15: _Iterable[float] | None = ...,
        mem_total_bytes: _Iterable[int] | None = ...,
        mem_used_bytes: _Iterable[int] | None = ...,
        swap_total_bytes: _Iterable[int] | None = ...,
        swap_used_bytes: _Iterable[int] | None = ...,
        net_rx_bps: _Iterable[float] | None = ...,
        net_tx_bps: _Iterable[float] | None = ...,
        disk_read_bps: _Iterable[float] | None = ...,
        disk_write_bps: _Iterable[float] | None = ...,
        uptime_s: _Iterable[float] | None = ...,
        diag_columns: _Mapping[int, FloatColumn] | None = ...,
        devices: _Iterable[DeviceColumnSeries | _Mapping[str, object]] | None = ...,
        stalls: _Iterable[SparseStallSample | _Mapping[str, object]] | None = ...,
        net: _Iterable[SparseNetSample | _Mapping[str, object]] | None = ...,
    ) -> None: ...

class ColumnarHistoryResponse(_message.Message):
    __slots__: tuple[str, ...] = ("hosts", "now_ms", "seconds", "strings")
    NOW_MS_FIELD_NUMBER: _ClassVar[int]
    SECONDS_FIELD_NUMBER: _ClassVar[int]
    HOSTS_FIELD_NUMBER: _ClassVar[int]
    STRINGS_FIELD_NUMBER: _ClassVar[int]
    now_ms: int
    seconds: int
    hosts: _containers.RepeatedCompositeFieldContainer[HostColumnSeries]
    strings: _containers.RepeatedScalarFieldContainer[str]
    def __init__(
        self,
        now_ms: int | None = ...,
        seconds: int | None = ...,
        hosts: _Iterable[HostColumnSeries | _Mapping[str, object]] | None = ...,
        strings: _Iterable[str] | None = ...,
    ) -> None: ...
