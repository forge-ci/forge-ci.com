"""The memory guard's snapshot and the host memory diagnostics, from the agent to ingest."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, cast

from fastapi.testclient import TestClient

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.ingest_v2 import envelope_values
from forge_dash.models import IngestSample
from forge_metrics_agent import (
    OPTIONAL_INGEST_FIELDS,
    Counters,
    attach_host_telemetry,
    encode_ingest_envelope,
    read_mem_guard,
    vm_diagnostics,
)

if TYPE_CHECKING:
    from pathlib import Path

NOW = 1_798_228_000.0
HOST = "dell-fsx3mn2"
GIB = 1024**3


def _sample() -> dict[str, object]:
    zero = ("load1", "load5", "load15", "net_rx_bps", "net_tx_bps", "disk_read_bps")
    return {
        "cpu_pct": 1.0,
        "cpu_count": 8,
        "mem_total_bytes": 100 * GIB,
        "mem_used_bytes": GIB,
        "swap_total_bytes": 0,
        "swap_used_bytes": 0,
        "disk_write_bps": 0.0,
        "uptime_s": 5.0,
        **dict.fromkeys(zero, 0.0),
    }


def _snapshot(path: Path) -> Path:
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "time": NOW,
                "mode": "enforce",
                "host": {"mem_total_bytes": 100 * GIB, "shmem_bytes": 3 * GIB},
                "jobs": [
                    {"lane": "lane-a", "scope": "job-1.scope", "memory_bytes": GIB, "frozen": True}
                ],
                "counters": {"freeze": 2},
            }
        )
    )
    return path


def _memory_diagnostics(root: Path) -> dict[str, int | float | str]:
    (root / "gh.slice").mkdir()
    (root / "gh.slice" / "memory.stat").write_text("anon 7\nshmem 5\nzswapped 2\n")
    counters = Counters(1.0, 0, 1, 0, 0, 0, 0, 0, 0, {})
    mem = {"MemTotal": 1000, "Shmem": 250, "AnonPages": 100, "Slab": 40, "SUnreclaim": 10}
    return vm_diagnostics(mem, counters, counters, cgroup_root=root)


def test_the_guard_snapshot_and_memory_diagnostics_reach_ingest_in_both_formats(
    tmp_path: Path,
) -> None:
    vm = _memory_diagnostics(tmp_path)
    assert (vm["shmem_bytes"], vm["shmem_ram_pct"], vm["anon_pages_bytes"]) == (250, 25.0, 100)
    assert (vm["gh_slice_anon_bytes"], vm["gh_slice_shmem_bytes"]) == (7, 5)
    values = {**_sample(), "diagnostics": {"vm": vm}}
    attach_host_telemetry(values, NOW, mem_guard_path=_snapshot(tmp_path / "mem-guard.json"))
    assert "mem_guard" in OPTIONAL_INGEST_FIELDS
    sent = IngestSample.model_validate({"mem_guard": values["mem_guard"], **values})
    assert sent.mem_guard is not None
    assert (sent.mem_guard.jobs[0].frozen, sent.mem_guard.counters) == (True, {"freeze": 2})

    wire = envelope_values(encode_ingest_envelope(values))
    decoded = IngestSample.model_validate(wire)
    assert decoded.mem_guard == sent.mem_guard
    assert decoded.diagnostics is not None
    assert decoded.diagnostics.vm is not None
    assert decoded.diagnostics.vm.gh_slice_zswapped_bytes == 2
    assert decoded.diagnostics.vm.slab_unreclaimable_bytes == 10

    settings = Settings(
        legacy_ingest=True, token_hashes={HOST: hashlib.sha256(b"host-key").hexdigest()}
    )
    app, _ = create_app(settings, clock=lambda: NOW)
    client = TestClient(app, base_url="https://forge-ci.com")
    auth = {"Authorization": "Bearer host-key", "X-Forge-Host": HOST}
    response = client.post("/api/ingest", json=cast("object", values), headers=auth)
    assert response.status_code < 300, response.text


def test_a_stale_snapshot_is_not_forwarded(tmp_path: Path) -> None:
    assert read_mem_guard(_snapshot(tmp_path / "mem-guard.json"), NOW + 3600) is None
