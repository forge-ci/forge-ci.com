#!/usr/bin/env python3
"""Lightweight standalone snapshotter for active ``soldr-gate-*.service`` units.

Standard library only (plus the local ``_env`` adapter), so systemd timers running
every 5s do not need to re-parse all of ``forge_metrics_agent.py``.

Environment:
  FORGE_REMOTE_GATES_SNAPSHOT  output path (default $FORGE_ATTESTATION_LIVE_DIR/remote-gates.json)
  FORGE_ATTESTATION_LIVE_DIR   base directory for remote-gates.json
                               (default /run/forge-attestation)
"""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, TypedDict

try:
    import _env
    from _env import EnvKey
except ModuleNotFoundError:  # python3 -I omits script dir from sys.path
    _env_spec = importlib.util.spec_from_file_location(
        "_env", Path(__file__).resolve().with_name("_env.py")
    )
    if _env_spec is None or _env_spec.loader is None:
        raise
    _env_mod = importlib.util.module_from_spec(_env_spec)
    sys.modules["_env"] = _env_mod
    _env_spec.loader.exec_module(_env_mod)
    import _env
    from _env import EnvKey

if TYPE_CHECKING:
    from collections.abc import Callable


class AttestationStage(Enum):
    """Pipeline stage for an active paired-worker or remote-gate attestation."""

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
    """Standard stream tag for scrubbed attestation output lines."""

    STDOUT = "stdout"
    STDERR = "stderr"


class SystemctlRunner(Protocol):
    def __call__(self, *args: str) -> str: ...


class JournalctlTailRunner(Protocol):
    def __call__(self, unit: str, lines: int = ...) -> list[str]: ...


class GateOutputLineWire(TypedDict):
    stream: str
    text: str


class RemoteGateEntryWire(TypedDict, total=False):
    session: str
    action: str
    crate_name: str | None
    stage: str
    started_unix_ms: int
    stage_started_unix_ms: int
    output_lines_total: int
    output_truncated: bool
    output_tail: list[GateOutputLineWire]
    commit: str


class RemoteGatesSnapshotWire(TypedDict):
    version: int
    observed_unix_ms: int
    active: list[RemoteGateEntryWire]
    recent: list[RemoteGateEntryWire]


@dataclass(frozen=True, slots=True)
class GateLabel:
    """Display-safe session id, crate hint, and commit parsed from a gate worker argv."""

    session: str
    crate_name: str | None = None
    commit: str | None = None


@dataclass(frozen=True, slots=True)
class GateOutputLine:
    """One scrubbed output line from a remote-gate unit's journal."""

    stream: OutputStream
    text: str

    def to_wire(self) -> GateOutputLineWire:
        return {"stream": self.stream.value, "text": self.text}


@dataclass(frozen=True, slots=True)
class GateJournal:
    """Parsed stage and bounded tail lines from a remote-gate unit's journal."""

    stage: AttestationStage | None
    tail: tuple[GateOutputLine, ...]


@dataclass(frozen=True, slots=True)
class RemoteGateEntry:
    """One active remote-gate systemd unit in ``remote-gates.json``."""

    session: str
    crate_name: str | None
    stage: AttestationStage
    started_unix_ms: int
    output_lines_total: int
    output_truncated: bool
    output_tail: tuple[GateOutputLine, ...]
    commit: str | None = None

    def to_wire(self) -> RemoteGateEntryWire:
        entry: RemoteGateEntryWire = {
            "session": self.session,
            "action": "remote-gate",
            "crate_name": self.crate_name,
            "stage": self.stage.value,
            "started_unix_ms": self.started_unix_ms,
            "stage_started_unix_ms": self.started_unix_ms,
            "output_lines_total": self.output_lines_total,
            "output_truncated": self.output_truncated,
            "output_tail": [line.to_wire() for line in self.output_tail],
        }
        if self.commit is not None:
            entry["commit"] = self.commit
        return entry


@dataclass(frozen=True, slots=True)
class RemoteGatesSnapshot:
    """On-disk ``remote-gates.json`` snapshot consumed by the metrics agent."""

    observed_unix_ms: int
    active: tuple[RemoteGateEntry, ...]

    def to_wire(self) -> RemoteGatesSnapshotWire:
        return {
            "version": 1,
            "observed_unix_ms": self.observed_unix_ms,
            "active": [entry.to_wire() for entry in self.active],
            "recent": [],
        }


REMOTE_GATE_MARK = "/soldr-dist/state/gates/"


@dataclass(frozen=True, slots=True)
class GateLimits:
    max_requests: int = 64
    max_output_line_chars: int = 240
    max_active_tail_lines: int = 40


GATE_LIMITS = GateLimits()

ATTESTATION_SNAPSHOT_DIR = Path("/run/forge-attestation")
GATE_SNAPSHOT = ATTESTATION_SNAPSHOT_DIR / "remote-gates.json"
SYSTEMCTL_TIMEOUT_S = 10
JOURNALCTL_TIMEOUT_S = 10

SAFE_IDENT = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
SAFE_SHORT = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
SAFE_COMMIT = re.compile(r"^[0-9a-fA-F]{7,64}$")
ANSI_ESCAPE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
SECRET_ASSIGN = re.compile(
    r"\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|GRANT_KEY)[A-Za-z0-9_]*)=([^\s'\"]+)",
    re.IGNORECASE,
)
SECRET_BEARER = re.compile(r"\b(Bearer|Basic)\s+\S+", re.IGNORECASE)
SECRET_TOKEN = re.compile(
    r"\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8,}|eyJ[A-Za-z0-9_-]{12,})\b"
)
GATE_STAGE_TAG = re.compile(r"^\[([a-z0-9_-]+)\]\s")
GATE_UNIT_RE = re.compile(r"^soldr-gate-.*\.service$")
GATE_STAGE_MAP: dict[str, AttestationStage] = {
    "setup": AttestationStage.SETUP,
    "preflight": AttestationStage.SETUP,
    "prerequisite": AttestationStage.PREPARE,
    "prepare": AttestationStage.PREPARE,
    "dylint": AttestationStage.DYLINT,
    "rust": AttestationStage.GATE,
    "gate": AttestationStage.GATE,
    "verify": AttestationStage.VERIFY,
    "return": AttestationStage.RETURN,
}


def log(message: str) -> None:
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {message}", file=sys.stderr)


def scrub_output_text(raw: str) -> str:
    """Strip ANSI codes and redact credentials from a single output line."""
    text = ANSI_ESCAPE.sub("", raw).replace("\t", " ")
    text = "".join(ch for ch in text if ch >= " " or ch == " ").rstrip()
    if not text:
        return ""
    if "-----BEGIN " in text and "PRIVATE KEY-----" in text:
        return "[REDACTED PRIVATE KEY]"
    text = SECRET_BEARER.sub(r"\1 [REDACTED]", text)
    text = SECRET_ASSIGN.sub(r"\1=[REDACTED]", text)
    text = SECRET_TOKEN.sub("[REDACTED]", text)
    return (
        text
        if len(text) <= GATE_LIMITS.max_output_line_chars
        else text[: GATE_LIMITS.max_output_line_chars - 1] + "…"
    )


def parse_gate_label_from_argv(argv: list[str]) -> GateLabel:
    """Extract display-safe session id, crate hint, and commit from a remote-gate worker argv."""
    for arg in argv[1:]:
        if REMOTE_GATE_MARK in arg and arg.endswith("/worker.py"):
            tail = arg.split(REMOTE_GATE_MARK, 1)[1]
            parts = tail.split("/")
            if len(parts) >= 2:  # noqa: PLR2004
                slug, raw_commit = parts[0], parts[1]
                commit_short = raw_commit[:12]
                commit = raw_commit if SAFE_COMMIT.fullmatch(raw_commit) else None
                repo = slug.removeprefix("--github-com-").rsplit("-", 1)[0]
                crate = repo.rsplit("-", 1)[-1] if repo else None
                crate_safe = crate if crate and SAFE_SHORT.fullmatch(crate) else None
                session = (
                    f"gate-{commit_short}"
                    if SAFE_IDENT.fullmatch(f"gate-{commit_short}")
                    else "gate"
                )
                return GateLabel(session=session, crate_name=crate_safe, commit=commit)
    return GateLabel(session="gate")


def resolve_binary(name: str, fallback: str) -> str:
    """Resolve a host binary from PATH (needed on NixOS), falling back to a standard path."""
    return shutil.which(name) or fallback


def systemctl(*args: str, timeout_s: float = SYSTEMCTL_TIMEOUT_S) -> str:
    return subprocess.run(  # noqa: S603
        (resolve_binary("systemctl", "/usr/bin/systemctl"), "--no-pager", *args),
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_s,
    ).stdout


def remote_gates_snapshot_path() -> Path:
    explicit = _env.get(EnvKey.FORGE_REMOTE_GATES_SNAPSHOT)
    if explicit:
        return Path(explicit)
    live_dir = _env.get(EnvKey.FORGE_ATTESTATION_LIVE_DIR)
    if live_dir:
        return Path(live_dir) / "remote-gates.json"
    return GATE_SNAPSHOT


def journalctl_tail(
    unit: str,
    lines: int = 40,
    *,
    timeout_s: float = JOURNALCTL_TIMEOUT_S,
) -> list[str]:
    try:
        result = subprocess.run(  # noqa: S603
            (
                resolve_binary("journalctl", "/usr/bin/journalctl"),
                "--no-pager",
                "-u",
                unit,
                "-n",
                str(lines),
                "-o",
                "cat",
            ),
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_s,
        )
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError, OSError) as exc:
        log(f"warning: journalctl tail failed for {unit} ({type(exc).__name__})")
        return []
    return result.stdout.splitlines() if result.returncode == 0 else []


def parse_gate_journal_lines(lines: list[str]) -> GateJournal:
    stage: AttestationStage | None = None
    tail: list[GateOutputLine] = []
    for raw in lines:
        clean = scrub_output_text(raw)
        if not clean:
            continue
        match = GATE_STAGE_TAG.match(clean)
        if match is not None:
            mapped = GATE_STAGE_MAP.get(match.group(1))
            if mapped is not None:
                stage = mapped
        stream = (
            OutputStream.STDERR
            if clean.startswith(("[FAIL]", "error:", "error["))
            else OutputStream.STDOUT
        )
        tail.append(GateOutputLine(stream=stream, text=clean))
    return GateJournal(stage=stage, tail=tuple(tail[-GATE_LIMITS.max_active_tail_lines :]))


def snapshot_remote_gates(
    path: Path,
    *,
    systemctl_fn: SystemctlRunner | None = None,
    journalctl_tail_fn: JournalctlTailRunner | None = None,
    log_fn: Callable[[str], None] | None = None,
) -> None:
    run_systemctl = systemctl if systemctl_fn is None else systemctl_fn
    run_journalctl = journalctl_tail if journalctl_tail_fn is None else journalctl_tail_fn
    emit_log = log if log_fn is None else log_fn

    try:
        listing = run_systemctl(
            "list-units",
            "--type=service",
            "--state=active",
            "--plain",
            "--no-legend",
            "soldr-gate-*.service",
        )
        names = sorted({line.split()[0] for line in listing.splitlines() if line.strip()})
        now = time.time()
        boot_wall = now - time.monotonic()
        active: list[RemoteGateEntry] = []
        for unit in names[: GATE_LIMITS.max_requests]:
            if not GATE_UNIT_RE.fullmatch(unit):
                continue
            props_raw = run_systemctl(
                "show",
                "--property=Id,ActiveEnterTimestampMonotonic,Description",
                unit,
            )
            props = dict(line.split("=", 1) for line in props_raw.splitlines() if "=" in line)
            started_us = int(props.get("ActiveEnterTimestampMonotonic", "0") or "0")
            started_ms = (
                int((boot_wall + started_us / 1e6) * 1000) if started_us > 0 else int(now * 1000)
            )
            desc = props.get("Description", "")
            label = parse_gate_label_from_argv(desc.split())
            session_id = (
                unit.removeprefix("soldr-gate-").removesuffix(".service")[:80]
                if label.session == "gate"
                else label.session
            )
            raw_lines = run_journalctl(unit, GATE_LIMITS.max_active_tail_lines)
            journal = parse_gate_journal_lines(raw_lines)
            active.append(
                RemoteGateEntry(
                    session=session_id,
                    crate_name=label.crate_name,
                    stage=journal.stage or AttestationStage.GATE,
                    started_unix_ms=started_ms,
                    output_lines_total=len(raw_lines),
                    output_truncated=len(raw_lines) >= GATE_LIMITS.max_active_tail_lines,
                    output_tail=journal.tail,
                    commit=label.commit,
                )
            )
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError, OSError) as exc:
        err_name = type(exc).__name__
        emit_log(
            f"warning: snapshot_remote_gates failed ({err_name}); preserving previous snapshot"
        )
        return

    snapshot = RemoteGatesSnapshot(observed_unix_ms=int(now * 1000), active=tuple(active))
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(snapshot.to_wire()), encoding="utf-8")
    temp.chmod(0o644)
    temp.replace(path)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args and args != ["--snapshot-remote-gates"]:
        log(f"usage: {Path(sys.argv[0]).name} [--snapshot-remote-gates]")
        return 2
    snapshot_remote_gates(remote_gates_snapshot_path())
    return 0


if __name__ == "__main__":
    sys.exit(main())
