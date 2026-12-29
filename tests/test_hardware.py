from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

import pytest
from fastapi.testclient import TestClient
from pydantic import TypeAdapter

from forge_dash.app import create_app
from forge_dash.browser_login import BrowserLogin
from forge_dash.config import Settings
from forge_dash.models import HostHardware, HostStatus, SeedMode
from forge_metrics_agent import (
    DiskKind,
    FilesystemType,
    HardwareReporter,
    collect_hardware,
    encode_ingest_envelope,
    parse_cpuinfo,
    read_runner_lanes,
)

if TYPE_CHECKING:
    from pathlib import Path

TOKEN = "hw-test-token"  # noqa: S105 - test fixture
HOSTS = TypeAdapter(list[HostStatus])
SAMPLE: dict[str, float] = {
    "cpu_pct": 1.0,
    "cpu_count": 64,
    "load1": 1.0,
    "load5": 1.0,
    "load15": 1.0,
    "mem_total_bytes": 128 * 2**30,
    "mem_used_bytes": 2**30,
    "swap_total_bytes": 0,
    "swap_used_bytes": 0,
    "net_rx_bps": 0.0,
    "net_tx_bps": 0.0,
    "disk_read_bps": 0.0,
    "disk_write_bps": 0.0,
    "uptime_s": 10.0,
}
MOUNTS = """/dev/sdb2 / btrfs rw 0 0
/dev/sdb2 /var/lib/docker btrfs rw 0 0
/dev/sdb1 /boot vfat rw 0 0
/dev/loop0 /run/x squashfs ro 0 0
"""
MODEL = "Intel(R) Xeon(R) Gold 6142 CPU @ 2.60GHz"


def cpuinfo(sockets: int, cores: int, threads_per_core: int) -> str:
    blocks: list[str] = []
    n = 0
    for socket in range(sockets):
        for _ in range(threads_per_core):
            for core in range(cores):
                fields = (
                    ("processor", n),
                    ("model name", MODEL),
                    ("physical id", socket),
                    ("core id", core),
                    ("cpu cores", cores),
                )
                blocks.append("".join(f"{k}\t: {v}\n" for k, v in fields))
                n += 1
    return "\n".join(blocks)


def test_parse_cpuinfo_counts_sockets_cores_threads() -> None:
    cpu = parse_cpuinfo(cpuinfo(2, 16, 2))
    assert (cpu.sockets, cpu.cores, cpu.threads) == (2, 32, 64)
    assert cpu.model == MODEL


def test_parse_cpuinfo_without_topology_is_one_socket() -> None:
    text = "processor\t: 0\nmodel name\t: DO-Regular\n\nprocessor\t: 1\nmodel name\t: DO-Regular\n"
    cpu = parse_cpuinfo(text)
    assert (cpu.sockets, cpu.cores, cpu.threads) == (1, 2, 2)


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    _ = path.write_text(text)


def disk(  # noqa: PLR0913, PLR0917
    sys: Path, name: str, sectors: int, rotational: int, model: str, parts: int = 0
) -> None:
    write(sys / "block" / name / "size", f"{sectors}\n")
    write(sys / "block" / name / "queue" / "rotational", f"{rotational}\n")
    if model:
        write(sys / "block" / name / "device" / "model", model + "   \n")
    for p in range(1, parts + 1):
        write(sys / "block" / name / f"{name}{p}" / "partition", f"{p}\n")


def fake_jw22(tmp_path: Path) -> tuple[Path, Path, Path]:
    proc, sys, labels = tmp_path / "proc", tmp_path / "sys", tmp_path / "labels"
    write(proc / "cpuinfo", cpuinfo(2, 16, 2))
    write(proc / "meminfo", "MemTotal:       131595264 kB\n")
    write(
        proc / "1" / "mounts",
        MOUNTS,
    )
    disk(sys, "nvme0n1", 1953525168, 0, "SPCC M.2 PCIe SSD")
    disk(sys, "sda", 3907029168, 1, "ST2000NX0253", parts=2)
    disk(sys, "sdb", 3907029168, 1, "ST2000NX0253", parts=2)
    disk(sys, "loop0", 34387560, 0, "")
    disk(sys, "zram0", 65797632, 0, "")
    disk(sys, "vdb", 992, 1, "")  # config drive
    fs = sys / "fs" / "btrfs" / "f7a1ca0e-235e-429a-8e42-da4fd5af5ec1"
    write(fs / "label", "fleet\n")
    for dev in ("sda2", "sdb2"):
        write(fs / "devices" / dev / "x", "")
    write(fs / "allocation" / "data" / "raid1" / "total_bytes", "1\n")
    write(fs / "allocation" / "data" / "total_bytes", "1\n")
    gate = sys / "fs" / "btrfs" / "9667d165-1ffe-4f74-9af4-9031c8dd318c"
    write(gate / "devices" / "loop0" / "x", "")
    write(gate / "allocation" / "data" / "single" / "total_bytes", "1\n")
    write(sys / "fs" / "btrfs" / "features" / "x", "")
    labels.mkdir()
    (labels / "forge-build").symlink_to("../../nvme0n1")
    (labels / "fleet").symlink_to("../../sda2")
    return proc, sys, labels


def test_collect_hardware_reads_disks_and_btrfs(tmp_path: Path) -> None:
    hw = collect_hardware(*fake_jw22(tmp_path))
    assert hw.mem_total_bytes == 131595264 * 1024
    assert hw.cpu.sockets == 2
    by_name = {d.name: d for d in hw.disks}
    assert sorted(by_name) == ["nvme0n1", "sda", "sdb"]
    nvme = by_name["nvme0n1"]
    assert (nvme.kind, nvme.model, nvme.size_bytes) == (
        DiskKind.NVME,
        "SPCC M.2 PCIe SSD",
        1953525168 * 512,
    )
    assert nvme.labels == ("forge-build",)
    assert by_name["sda"].kind is DiskKind.HDD
    assert by_name["sda"].model == "ST2000NX0253"
    assert by_name["sda"].labels == ("fleet",)
    assert by_name["sdb"].mounts == ("/", "/boot", "/var/lib/docker")
    assert len(hw.filesystems) == 1
    fs = hw.filesystems[0]
    assert (fs.type, fs.label, fs.profile, fs.disks) == (
        FilesystemType.BTRFS,
        "fleet",
        "raid1",
        ("sda", "sdb"),
    )
    _ = HostHardware.model_validate(hw.to_wire())


def test_collect_hardware_survives_missing_sysfs(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    write(proc / "cpuinfo", cpuinfo(1, 2, 1))
    write(proc / "meminfo", "MemTotal: 4000000 kB\n")
    hw = collect_hardware(proc, tmp_path / "nosys", tmp_path / "nolabels")
    assert hw.disks == ()
    assert hw.filesystems == ()
    _ = HostHardware.model_validate(hw.to_wire())


def test_reporter_sends_until_acknowledged_then_periodically(tmp_path: Path) -> None:
    reporter = HardwareReporter(*fake_jw22(tmp_path), every_s=300)
    assert reporter.due(0.0) is not None
    assert reporter.due(10.0) is not None  # not acknowledged yet: keep sending
    reporter.sent(10.0)
    assert reporter.due(100.0) is None
    assert reporter.due(311.0) is not None


def test_backend_keeps_hardware_across_plain_samples(tmp_path: Path) -> None:
    now = [1_000_000.0]
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": hashlib.sha256(TOKEN.encode()).hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: now[0])
    client = TestClient(app)
    hw = collect_hardware(*fake_jw22(tmp_path)).to_wire()
    headers = {"Authorization": f"Bearer {TOKEN}"}
    first = json.dumps({**SAMPLE, "hardware": hw})
    assert client.post("/api/ingest", content=first, headers=headers).status_code == 204
    now[0] += 10
    plain = json.dumps(SAMPLE)
    assert client.post("/api/ingest", content=plain, headers=headers).status_code == 204
    hosts = {h.host.id: h for h in HOSTS.validate_json(client.get("/api/hosts").content)}
    got = hosts["dell-jw22zc3"].hardware
    assert got is not None
    assert got.cpu.threads == 64
    assert got.disks[0].name == "nvme0n1"
    latest = hosts["dell-jw22zc3"].latest
    assert latest is not None
    assert latest.hardware is None
    assert hosts["admin-droplet"].hardware is None


def test_backend_takes_hardware_from_a_protobuf_envelope(tmp_path: Path) -> None:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": hashlib.sha256(TOKEN.encode()).hexdigest()},
    )
    app, dash = create_app(settings, clock=lambda: 1_000_000.0)
    hw = collect_hardware(*fake_jw22(tmp_path)).to_wire()
    response = TestClient(app).post(
        "/api/v2/ingest",
        content=encode_ingest_envelope({**SAMPLE, "hardware": hw}),
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/x-protobuf"},
    )
    assert response.status_code == 204
    assert dash.store.hardware("dell-jw22zc3") == HostHardware.model_validate(hw)
    latest = dash.store.latest("dell-jw22zc3")
    assert latest is not None
    assert latest.hardware is None


LANES = {
    "cap": 18,
    "updated_at": 100,
    "lanes": [
        {"name": "obs-rust", "max": 6, "busy": 4},
        {"name": "forge-ci", "max": 6, "busy": 0},
        {"name": "fastled", "max": 2, "busy": 0},
        {"name": "talos-hq", "max": 2, "busy": 0},
    ],
}


def test_lane_capacity_is_min_of_cap_and_lane_max(tmp_path: Path) -> None:
    path = tmp_path / "runner-lanes.json"
    _ = path.write_text(json.dumps(LANES))
    got = read_runner_lanes(path, 110)
    assert got.get("gh_runner_slots") == 16  # min(18, 6+6+2+2)
    assert got.get("gh_runner_slots_updated_at") == 100
    assert got.get("gh_lanes") == LANES["lanes"]
    _ = path.write_text(json.dumps({**LANES, "cap": 10}))
    assert read_runner_lanes(path, 110).get("gh_runner_slots") == 10
    assert read_runner_lanes(path, 1000) == {}  # stale
    _ = path.write_text('{"cap": "x"}')
    assert read_runner_lanes(path, 110) == {}
    assert read_runner_lanes(tmp_path / "missing", 110) == {}


def test_lane_carries_compiled_seed_warmth(tmp_path: Path) -> None:
    lanes = [
        {"name": "obs-rust", "max": 6, "busy": 4, "seed_mode": "warm", "seed_compile_s": 207},
        {"name": "forge-ci", "max": 6, "busy": 0, "seed_mode": "bogus", "seed_compile_s": -1},
    ]
    path = tmp_path / "runner-lanes.json"
    _ = path.write_text(json.dumps({**LANES, "lanes": lanes}))
    got = read_runner_lanes(path, 110).get("gh_lanes")
    assert got is not None
    assert got[0] == lanes[0]
    assert got[1] == {"name": "forge-ci", "max": 6, "busy": 0}  # invalid seed fields dropped


def test_backend_accepts_seed_warmth() -> None:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": hashlib.sha256(TOKEN.encode()).hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: 1000.0)
    client = TestClient(app)
    lane = {"name": "obs-rust", "max": 6, "busy": 4, "seed_mode": "cold", "seed_compile_s": 225}
    body = json.dumps({**SAMPLE, "gh_lanes": [lane]})
    headers = {"Authorization": f"Bearer {TOKEN}"}
    assert client.post("/api/ingest", content=body, headers=headers).status_code == 204
    hosts = {h.host.id: h for h in HOSTS.validate_json(client.get("/api/hosts").content)}
    latest = hosts["dell-jw22zc3"].latest
    assert latest is not None
    seen = (latest.gh_lanes or [])[0]
    assert (seen.seed_mode, seen.seed_compile_s) == (SeedMode.COLD, 225)


def test_backend_accepts_lane_breakdown() -> None:
    settings = Settings(
        legacy_ingest=True,
        token_hashes={"dell-jw22zc3": hashlib.sha256(TOKEN.encode()).hexdigest()},
    )
    app, _ = create_app(settings, clock=lambda: 1000.0)
    client = TestClient(app)
    body = json.dumps(
        {
            **SAMPLE,
            "gh_lanes": LANES["lanes"],
            "gh_runner_slots": 16,
            "gh_runner_slots_updated_at": 999.0,
        }
    )
    headers = {"Authorization": f"Bearer {TOKEN}"}
    assert client.post("/api/ingest", content=body, headers=headers).status_code == 204
    hosts = {h.host.id: h for h in HOSTS.validate_json(client.get("/api/hosts").content)}
    latest = hosts["dell-jw22zc3"].latest
    assert latest is not None
    assert next((lane.name, lane.max, lane.busy) for lane in latest.gh_lanes or []) == (
        "obs-rust",
        6,
        4,
    )


@pytest.fixture(autouse=True)
def legacy_admin(monkeypatch: pytest.MonkeyPatch) -> None:
    def signed_in(_browser: BrowserLogin, _request: object) -> bool:
        return True

    monkeypatch.setattr(BrowserLogin, "signed_in", signed_in)
