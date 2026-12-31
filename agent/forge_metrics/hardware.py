"""Static host hardware discovery and periodic reporting for forge-metrics-agent."""

from __future__ import annotations

import contextlib
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, NamedTuple, Protocol, TypedDict, final

from forge_metrics.types import DiskKind, FilesystemType

if TYPE_CHECKING:
    from pathlib import Path

HARDWARE_EVERY_S = 300.0
BTRFS_PROFILES: tuple[str, ...] = (
    "raid1c4",
    "raid1c3",
    "raid10",
    "raid1",
    "raid0",
    "raid5",
    "raid6",
    "dup",
    "single",
)


@dataclass(frozen=True, slots=True)
class DiskProbe:
    max_mounts_per_disk: int = 8
    min_disk_bytes: int = 64 << 20  # cloud config drives (a few hundred KB) are not storage
    sector_bytes: int = 512


DISK_PROBE = DiskProbe()

_WHOLE_DISK = re.compile(r"^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$")
_MIN_MOUNT_FIELDS = 2


if TYPE_CHECKING:
    from forge_metrics.ingest import HostIngestPayloadWire


class CpuHardwareWire(TypedDict):
    model: str
    sockets: int
    cores: int
    threads: int


class DiskHardwareWire(TypedDict):
    name: str
    model: str
    size_bytes: int
    kind: str
    labels: list[str]
    mounts: list[str]


class FilesystemHardwareWire(TypedDict):
    type: str
    label: str
    profile: str
    disks: list[str]


class HardwareWire(TypedDict):
    cpu: CpuHardwareWire
    mem_total_bytes: int
    disks: list[DiskHardwareWire]
    filesystems: list[FilesystemHardwareWire]


class HardwareSink(Protocol):
    """Target sample mapping that accepts a serialized ``hardware`` payload."""

    def __setitem__(self, key: Literal["hardware"], value: HardwareWire, /) -> None: ...


@dataclass(frozen=True, slots=True)
class CpuInfo:
    model: str
    sockets: int
    cores: int  # physical cores, all sockets
    threads: int  # logical CPUs


@dataclass(frozen=True, slots=True)
class BlockDevice:
    name: str
    model: str
    size_bytes: int
    kind: DiskKind
    labels: tuple[str, ...]
    mounts: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Filesystem:
    type: FilesystemType
    label: str
    profile: str
    disks: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Hardware:
    """Static description of the machine; sent every few minutes, not every sample."""

    cpu: CpuInfo
    mem_total_bytes: int
    disks: tuple[BlockDevice, ...]
    filesystems: tuple[Filesystem, ...]

    def to_wire(self) -> HardwareWire:
        return {
            "cpu": {
                "model": self.cpu.model,
                "sockets": self.cpu.sockets,
                "cores": self.cpu.cores,
                "threads": self.cpu.threads,
            },
            "mem_total_bytes": self.mem_total_bytes,
            "disks": [
                {
                    "name": d.name,
                    "model": d.model,
                    "size_bytes": d.size_bytes,
                    "kind": d.kind.value,
                    "labels": list(d.labels),
                    "mounts": list(d.mounts),
                }
                for d in self.disks
            ],
            "filesystems": [
                {
                    "type": f.type.value,
                    "label": f.label,
                    "profile": f.profile,
                    "disks": list(f.disks),
                }
                for f in self.filesystems
            ],
        }


@dataclass(frozen=True, slots=True)
class _CoreKey:
    socket: str
    core_id: str


class HardwarePaths(NamedTuple):
    proc_root: Path
    sys_root: Path
    labels_dir: Path


def _parse_meminfo(meminfo: str) -> dict[str, int]:
    """Return /proc/meminfo values in bytes."""
    out: dict[str, int] = {}
    for line in meminfo.splitlines():
        name, _, rest = line.partition(":")
        parts = rest.split()
        if parts and parts[0].isdigit():
            scale = 1024 if len(parts) > 1 and parts[1] == "kB" else 1
            out[name] = int(parts[0]) * scale
    return out


def parse_cpuinfo(text: str) -> CpuInfo:
    threads = 0
    model = ""
    sockets: set[str] = set()
    cores: set[_CoreKey] = set()
    for block in re.split(r"\n\s*\n", text):
        fields: dict[str, str] = {}
        for line in block.splitlines():
            key, sep, value = line.partition(":")
            if sep:
                fields[key.strip()] = value.strip()
        if "processor" not in fields:
            continue
        threads += 1
        model = model or fields.get("model name", fields.get("Processor", ""))
        socket = fields.get("physical id", "0")
        sockets.add(socket)
        if "core id" in fields:
            cores.add(_CoreKey(socket, fields["core id"]))
    return CpuInfo(model[:120], max(1, len(sockets)), len(cores) or threads, max(1, threads))


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _parents(sys_block: Path) -> dict[str, str]:
    """Map every whole disk and its partitions to the whole disk's name."""
    out: dict[str, str] = {}
    with contextlib.suppress(OSError):
        for disk in sys_block.iterdir():
            if not _WHOLE_DISK.fullmatch(disk.name):
                continue
            out[disk.name] = disk.name
            with contextlib.suppress(OSError):
                for child in disk.iterdir():
                    if (child / "partition").exists():
                        out[child.name] = disk.name
    return out


def _labels(labels_dir: Path, parents: dict[str, str]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    with contextlib.suppress(OSError):
        for link in sorted(labels_dir.iterdir()):
            with contextlib.suppress(OSError):
                disk = parents.get(link.readlink().name)
                if disk is not None:
                    out.setdefault(disk, []).append(link.name[:64])
    return out


def _mounts(proc_root: Path, parents: dict[str, str]) -> dict[str, set[str]]:
    text = _read(proc_root / "1" / "mounts") or _read(proc_root / "mounts")
    out: dict[str, set[str]] = {}
    for line in text.splitlines():
        fields = line.split()
        if len(fields) >= _MIN_MOUNT_FIELDS and fields[0].startswith("/dev/"):
            disk = parents.get(fields[0].removeprefix("/dev/"))
            if disk is not None:
                out.setdefault(disk, set()).add(fields[1].replace("\\040", " ")[:128])
    return out


def _kind(name: str, rotational: str) -> DiskKind:
    if name.startswith("nvme"):
        return DiskKind.NVME
    if name.startswith(("vd", "xvd")):
        return DiskKind.VIRTUAL
    return DiskKind.HDD if rotational == "1" else DiskKind.SSD


def _btrfs(sys_root: Path, parents: dict[str, str]) -> list[Filesystem]:
    out: list[Filesystem] = []
    with contextlib.suppress(OSError):
        for fs in sorted((sys_root / "fs" / "btrfs").iterdir()):
            devices = fs / "devices"
            if not devices.is_dir():
                continue
            with contextlib.suppress(OSError):
                disks = sorted({parents[d.name] for d in devices.iterdir() if d.name in parents})
                if not disks:
                    continue  # loop-backed images are not hardware
                data = fs / "allocation" / "data"
                profile = next((p for p in BTRFS_PROFILES if (data / p).is_dir()), "")
                out.append(
                    Filesystem(
                        FilesystemType.BTRFS,
                        _read(fs / "label")[:64],
                        profile,
                        tuple(disks),
                    )
                )
    return out


def collect_hardware(proc_root: Path, sys_root: Path, labels_dir: Path) -> Hardware:
    """CPU, memory and physical disks from /proc and sysfs (loop, zram and dm skipped)."""
    sys_block = sys_root / "block"
    parents = _parents(sys_block)
    labels = _labels(labels_dir, parents)
    mounts = _mounts(proc_root, parents)
    disks: list[BlockDevice] = []
    for name in sorted(set(parents.values())):
        base = sys_block / name
        try:
            size = int(_read(base / "size") or "0") * DISK_PROBE.sector_bytes
        except ValueError:
            size = 0
        if size < DISK_PROBE.min_disk_bytes:
            continue
        disks.append(
            BlockDevice(
                name,
                _read(base / "device" / "model")[:64],
                size,
                _kind(name, _read(base / "queue" / "rotational")),
                tuple(labels.get(name, [])),
                tuple(sorted(mounts.get(name, set()))[: DISK_PROBE.max_mounts_per_disk]),
            )
        )
    return Hardware(
        parse_cpuinfo(_read(proc_root / "cpuinfo")),
        _parse_meminfo(_read(proc_root / "meminfo")).get("MemTotal", 0),
        tuple(disks[:16]),
        tuple(_btrfs(sys_root, parents)[:8]),
    )


@final
class HardwareReporter:
    """Decides when the static hardware block rides along with a sample."""

    def __init__(
        self, proc_root: Path, sys_root: Path, labels_dir: Path, every_s: float = HARDWARE_EVERY_S
    ) -> None:
        self.paths = HardwarePaths(proc_root, sys_root, labels_dir)
        self.every_s = every_s
        self.last_sent: float | None = None
        self.pending = False

    def due(self, now: float) -> HardwareWire | None:
        """The hardware block when it should ride along with this sample."""
        self.pending = False
        if self.last_sent is not None and now - self.last_sent < self.every_s:
            return None
        try:
            wire = collect_hardware(*self.paths).to_wire()
        except (OSError, ValueError):
            return None
        self.pending = True
        return wire

    def attach(self, values: HardwareSink | HostIngestPayloadWire, now: float) -> None:
        wire = self.due(now)
        if wire is not None:
            values["hardware"] = wire

    def sent(self, now: float) -> None:
        """The last sample was accepted; if it carried hardware, wait before resending."""
        if self.pending:
            self.last_sent = now
            self.pending = False
