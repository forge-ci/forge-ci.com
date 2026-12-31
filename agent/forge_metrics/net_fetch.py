"""Per-resource network download attribution from nginx cache logs and snapshots."""

from __future__ import annotations

import contextlib
import json
import math
import re
from dataclasses import dataclass
from http import HTTPStatus
from pathlib import Path
from typing import NamedTuple, NotRequired, TypedDict, cast, final

from forge_metrics.types import (
    NetworkResourceSource,
    NginxCacheStatus,
    nonneg_int,
    parse_enum,
    read_bounded_text,
)

NGINX_LOG_DIR = Path("/var/log/nginx")
NET_FETCH_SNAPSHOT = Path("/run/forge/net-fetch.json")
NET_FETCH_MAX_AGE_S = 30.0


@dataclass(frozen=True, slots=True)
class FetchLimits:
    max_read_bytes: int = 2 * 1024 * 1024
    max_resources: int = 8
    max_resource_len: int = 128


FETCH_LIMITS = FetchLimits()

NET_FETCH_MAX_RATE = 1e12
NET_FETCH_MAX_REQUESTS = 1_000_000
URL_CACHE_LABELS: dict[str, str] = {
    "pypi": "pypi.org",
    "npm": "registry.npmjs.org",
    "goproxy": "proxy.golang.org",
    "rustup": "static.rust-lang.org",
    "crates": "crates.io",
    "-": "github.com/releases",
}
ACTIONS_CACHE_LABELS: dict[str, str] = {
    "archive": "actions-cache",
    "actions_archive": "actions-cache",
    "github_lookup": "actions.githubusercontent.com",
    "actions_fallback": "actions.githubusercontent.com",
}
_CACHE_HIT_STATUSES: frozenset[NginxCacheStatus] = frozenset(
    {
        NginxCacheStatus.HIT,
        NginxCacheStatus.STALE,
        NginxCacheStatus.UPDATING,
        NginxCacheStatus.REVALIDATED,
    }
)
_CACHE_MISS_STATUSES: frozenset[NginxCacheStatus] = frozenset(
    {
        NginxCacheStatus.MISS,
        NginxCacheStatus.EXPIRED,
        NginxCacheStatus.BYPASS,
    }
)


@dataclass(frozen=True, slots=True)
class LogFields:
    url: int = 6
    apt: int = 7
    actions: int = 5


LOG_FIELDS = LogFields()

_SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$")
_SAFE_RESOURCE_RE = re.compile(r"^[\x21-\x7e]{1,128}$")
_UPSTREAM_LEN_RE = re.compile(r"^[0-9 :,-]+$")
_DIGIT_RUN_RE = re.compile(r"[0-9]+")
_MSEC_RE = re.compile(r"^[0-9]+\.[0-9]{3}$")
_MULTI_SLASH_RE = re.compile(r"/{2,}")


class ParsedCacheLine(NamedTuple):
    resource: str
    origin_bytes: int
    cached_bytes: int


class _CacheBytes(NamedTuple):
    origin_bytes: int
    cached_bytes: int


class _TailRead(NamedTuple):
    lines: list[str]
    exists: bool


class NetFetchEntryWire(TypedDict):
    resource: str
    rx_bps: float
    cached_bps: float
    source: str
    requests: NotRequired[int]


def sanitize_net_resource(raw: str) -> str | None:
    """Normalize a resource name (strip scheme, credentials, query, fragments, control chars)."""
    text = raw.strip()
    if not text:
        return None
    for scheme in ("https://", "http://"):
        if text.lower().startswith(scheme):
            text = text[len(scheme) :]
            break
    head, sep, rest = text.partition("/")
    if "@" in head:
        head = head.rsplit("@", 1)[-1]
    text = f"{head}/{rest}" if sep else head
    for delimiter in ("?", "#"):
        text = text.partition(delimiter)[0]
    text = _MULTI_SLASH_RE.sub("/", text).strip("/")
    text = "".join(ch for ch in text if "!" <= ch <= "~")[: FETCH_LIMITS.max_resource_len]
    if not text or not _SAFE_RESOURCE_RE.fullmatch(text):
        return None
    return text


def _sum_upstream_lengths(received: str) -> int:
    return sum(int(match.group(0)) for match in _DIGIT_RUN_RE.finditer(received))


def _classify_cache_bytes(status: str, sent: str, received: str) -> _CacheBytes | None:
    """Return ``(origin_bytes, cached_bytes)`` for an nginx cache access log row."""
    if not sent.isdigit():
        return None
    clean_received = received.strip('"')
    if not _UPSTREAM_LEN_RE.fullmatch(clean_received):
        return None
    parsed_status = parse_enum(NginxCacheStatus, status)
    if parsed_status in _CACHE_HIT_STATUSES:
        return _CacheBytes(0, int(sent))
    if parsed_status in _CACHE_MISS_STATUSES or (status == "-" and clean_received != "-"):
        return _CacheBytes(_sum_upstream_lengths(clean_received), 0)
    return None


def parse_url_cache_line(line: str) -> ParsedCacheLine | None:
    """Parse one 6-field ``forge_url`` line into ``(resource, origin_bytes, cached_bytes)``."""
    parts = line.split(maxsplit=LOG_FIELDS.url - 1)
    if len(parts) != LOG_FIELDS.url or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, _ip, upstream, status, sent, received = parts
    label = URL_CACHE_LABELS.get(upstream)
    if label is None:
        return None
    counts = _classify_cache_bytes(status, sent, received)
    if counts is None or (counts.origin_bytes == 0 and counts.cached_bytes == 0):
        return None
    return ParsedCacheLine(label, counts.origin_bytes, counts.cached_bytes)


def parse_apt_cache_line(line: str) -> ParsedCacheLine | None:
    """Parse one 7-field ``forge_apt`` line into ``(resource, origin_bytes, cached_bytes)``."""
    parts = line.split(maxsplit=LOG_FIELDS.apt - 1)
    if len(parts) != LOG_FIELDS.apt or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, _ip, host, status, _http_status, sent, received = parts
    if not _SAFE_HOST_RE.fullmatch(host):
        return None
    counts = _classify_cache_bytes(status, sent, received)
    if counts is None or (counts.origin_bytes == 0 and counts.cached_bytes == 0):
        return None
    return ParsedCacheLine(host.lower(), counts.origin_bytes, counts.cached_bytes)


def parse_actions_cache_line(line: str) -> ParsedCacheLine | None:
    """Parse a 5-field ``forge_actions_*`` line as ``(resource, origin, cached)`` bytes."""
    parts = line.split()
    if len(parts) != LOG_FIELDS.actions or not _MSEC_RE.fullmatch(parts[0]):
        return None
    _ts, kind, _method, status_str, sent = parts
    label = ACTIONS_CACHE_LABELS.get(kind)
    if label is None or not status_str.isdigit() or not sent.isdigit():
        return None
    status_code = int(status_str)
    size = int(sent)
    if not (HTTPStatus.OK <= status_code < HTTPStatus.MULTIPLE_CHOICES) or size <= 0:
        return None
    return ParsedCacheLine(label, size, 0)


def _bounded_rate(value: object) -> float | None:
    if (
        type(value) in {int, float}
        and isinstance(value, int | float)
        and math.isfinite(value)
        and 0.0 <= value <= NET_FETCH_MAX_RATE
    ):
        return float(value)
    return None


@dataclass(frozen=True, slots=True)
class NetFetchEntry:
    resource: str
    rx_bps: float
    cached_bps: float
    source: NetworkResourceSource
    requests: int | None = None

    def to_wire(self) -> NetFetchEntryWire:
        out: NetFetchEntryWire = {
            "resource": self.resource,
            "rx_bps": self.rx_bps,
            "cached_bps": self.cached_bps,
            "source": self.source.value,
        }
        if self.requests is not None:
            out["requests"] = self.requests
        return out


def parse_net_fetch_snapshot(path: Path, now: float) -> tuple[NetFetchEntry, ...] | None:
    """Read and type an optional fresh ``/run/forge/net-fetch.json`` snapshot."""
    text = read_bounded_text(path)
    if text is None:
        return None
    try:
        parsed = cast("object", json.loads(text))
    except (ValueError, RecursionError):
        return None
    if not isinstance(parsed, dict):
        return None
    snapshot = cast("dict[str, object]", parsed)
    observed = snapshot.get("observed_at")
    if (
        type(observed) not in {int, float}
        or not isinstance(observed, int | float)
        or not math.isfinite(observed)
        or not 0.0 <= now - observed <= NET_FETCH_MAX_AGE_S
    ):
        return None
    raw_items = snapshot.get("resources")
    if not isinstance(raw_items, list):
        return None
    out: list[NetFetchEntry] = []
    for item in cast("list[object]", raw_items)[: FETCH_LIMITS.max_resources * 2]:
        if not isinstance(item, dict):
            continue
        fields = cast("dict[str, object]", item)
        raw_name = fields.get("resource")
        name = sanitize_net_resource(raw_name) if isinstance(raw_name, str) else None
        rx_bps = _bounded_rate(fields.get("rx_bps"))
        cached_bps = _bounded_rate(fields.get("cached_bps", 0.0))
        if name is None or rx_bps is None or cached_bps is None:
            continue
        if rx_bps == 0.0 and cached_bps == 0.0:
            continue
        source = (
            parse_enum(NetworkResourceSource, fields.get("source"))
            or NetworkResourceSource.SNAPSHOT
        )
        out.append(
            NetFetchEntry(
                resource=name,
                rx_bps=rx_bps,
                cached_bps=cached_bps,
                source=source,
                requests=nonneg_int(fields.get("requests"), NET_FETCH_MAX_REQUESTS),
            )
        )
    return tuple(out)


def read_net_fetch_snapshot(path: Path, now: float) -> list[NetFetchEntryWire] | None:
    """Read an optional fresh ``/run/forge/net-fetch.json`` download breakdown snapshot."""
    entries = parse_net_fetch_snapshot(path, now)
    return [entry.to_wire() for entry in entries] if entries is not None else None


@final
class _LogTailer:
    """Incremental line reader for one append-only log file, resilient to rotation."""

    def __init__(self, path: Path, *, start_at_end: bool = True) -> None:
        self.path = path
        self._inode: int | None = None
        self._offset: int = 0
        self._primed = False
        if start_at_end:
            with contextlib.suppress(OSError):
                st = path.stat()
                self._inode = st.st_ino
                self._offset = st.st_size
                self._primed = True

    def read_lines(self) -> _TailRead:
        """Return ``(new_complete_lines, file_exists)`` since the previous read."""
        try:
            st = self.path.stat()
        except OSError:
            self._inode = None
            self._offset = 0
            return _TailRead([], exists=False)
        if not self._primed:
            self._inode = st.st_ino
            self._offset = 0
            self._primed = True
        elif self._inode != st.st_ino or st.st_size < self._offset:
            self._inode = st.st_ino
            self._offset = 0
        available = st.st_size - self._offset
        if available <= 0:
            return _TailRead([], exists=True)
        skipped_head = available > FETCH_LIMITS.max_read_bytes
        start = st.st_size - FETCH_LIMITS.max_read_bytes if skipped_head else self._offset
        try:
            with self.path.open("rb") as stream:
                stream.seek(start)
                chunk = stream.read(FETCH_LIMITS.max_read_bytes)
        except OSError:
            return _TailRead([], exists=True)
        last_nl = chunk.rfind(b"\n")
        if last_nl < 0:
            return _TailRead([], exists=True)
        self._offset = start + last_nl + 1
        complete = chunk[:last_nl]
        if skipped_head:
            first_nl = complete.find(b"\n")
            complete = complete[first_nl + 1 :] if first_nl >= 0 else b""
        if not complete:
            return _TailRead([], exists=True)
        return _TailRead(complete.decode("utf-8", errors="replace").splitlines(), exists=True)


@dataclass(slots=True)
class _ResourceAccum:
    rx_bps: float = 0.0
    cached_bps: float = 0.0
    requests: int = 0
    source: NetworkResourceSource = NetworkResourceSource.SNAPSHOT


@dataclass(frozen=True, slots=True)
class _LogSource:
    tailer: _LogTailer
    source: NetworkResourceSource


@final
class NetworkFetchMonitor:
    """Track per-resource download rates from local cache logs and optional snapshots."""

    def __init__(
        self,
        log_dir: Path | None = NGINX_LOG_DIR,
        snapshot_path: Path | None = NET_FETCH_SNAPSHOT,
        *,
        start_at_end: bool = True,
    ) -> None:
        self.snapshot_path = snapshot_path
        self._logs: tuple[_LogSource, ...] = (
            (
                _LogSource(
                    _LogTailer(log_dir / "forge-url-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.URL_CACHE,
                ),
                _LogSource(
                    _LogTailer(log_dir / "forge-apt-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.APT_CACHE,
                ),
                _LogSource(
                    _LogTailer(log_dir / "forge-actions-cache.log", start_at_end=start_at_end),
                    NetworkResourceSource.ACTIONS_CACHE,
                ),
            )
            if log_dir is not None
            else ()
        )

    def _consume_log(
        self,
        tailer: _LogTailer,
        source: NetworkResourceSource,
        seconds: float,
        totals: dict[str, _ResourceAccum],
    ) -> bool:
        read = tailer.read_lines()
        if not read.exists or seconds <= 0:
            return read.exists
        parser = (
            parse_url_cache_line
            if source is NetworkResourceSource.URL_CACHE
            else parse_apt_cache_line
            if source is NetworkResourceSource.APT_CACHE
            else parse_actions_cache_line
        )
        for line in read.lines:
            parsed = parser(line)
            if parsed is None:
                continue
            acc = totals.get(parsed.resource)
            if acc is None:
                acc = _ResourceAccum(source=source)
                totals[parsed.resource] = acc
            acc.rx_bps += parsed.origin_bytes / seconds
            acc.cached_bps += parsed.cached_bytes / seconds
            acc.requests += 1
        return True

    def _consume_snapshot(self, now: float, totals: dict[str, _ResourceAccum]) -> bool:
        if self.snapshot_path is None:
            return False
        snap = parse_net_fetch_snapshot(self.snapshot_path, now)
        if snap is None:
            return False
        for item in snap:
            acc = totals.get(item.resource)
            if acc is None:
                acc = _ResourceAccum(source=item.source)
                totals[item.resource] = acc
            acc.rx_bps += item.rx_bps
            acc.cached_bps += item.cached_bps
            if item.requests is not None:
                acc.requests += item.requests
        return True

    def sample(self, seconds: float, now: float) -> list[NetFetchEntryWire] | None:
        """Return top downloaded resources for this interval, or ``None`` if no source exists."""
        totals: dict[str, _ResourceAccum] = {}
        observed = False
        for log_source in self._logs:
            if self._consume_log(log_source.tailer, log_source.source, seconds, totals):
                observed = True
        if self._consume_snapshot(now, totals):
            observed = True
        if not observed:
            return None
        ranked_names = sorted(
            (name for name, acc in totals.items() if acc.rx_bps > 0.0 or acc.cached_bps > 0.0),
            key=lambda name: (-totals[name].rx_bps, -totals[name].cached_bps, name),
        )[: FETCH_LIMITS.max_resources]
        out: list[NetFetchEntryWire] = []
        for name in ranked_names:
            acc = totals[name]
            out.append(
                NetFetchEntry(
                    resource=name,
                    rx_bps=round(min(acc.rx_bps, NET_FETCH_MAX_RATE), 1),
                    cached_bps=round(min(acc.cached_bps, NET_FETCH_MAX_RATE), 1),
                    source=acc.source,
                    requests=min(acc.requests, NET_FETCH_MAX_REQUESTS)
                    if acc.requests > 0
                    else None,
                ).to_wire()
            )
        return out
