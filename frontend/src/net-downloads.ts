import type { HostInfo, NetworkResource, NetworkResourceSource, Sample } from "./api";
import { seriesColorVar } from "./series-color";

/** Maximum age of a sample still considered "live now" for the header summary. */
export const LIVE_NOW_S = 20;
/** Short rolling lookback used when the single latest tick is between bursts. */
export const LIVE_RECENT_S = 30;
/** Default sample spacing when estimating bytes from a single isolated sample. */
const DEFAULT_STEP_S = 5;
const MAX_STEP_S = 30;

export interface HostDownloadContribution {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  readonly rxBps: number;
  readonly cachedBps: number;
  readonly rxBytes: number;
  readonly cachedBytes: number;
}

export interface AggregatedDownload {
  readonly resource: string;
  readonly rxBps: number;
  readonly cachedBps: number;
  readonly peakRxBps: number;
  readonly rxBytes: number;
  readonly cachedBytes: number;
  readonly requests: number;
  readonly source?: NetworkResourceSource;
  readonly hosts: readonly HostDownloadContribution[];
}

export interface DownloadView {
  readonly hasTelemetry: boolean;
  readonly totalRxBps: number;
  readonly totalCachedBps: number;
  readonly totalRxBytes: number;
  readonly totalCachedBytes: number;
  readonly items: readonly AggregatedDownload[];
}

export type HoverDownloadMode = "live" | "recent" | "window" | "idle" | "unavailable";

export interface NetworkDownloadsSummary {
  readonly hasTelemetry: boolean;
  readonly live: DownloadView;
  readonly window: DownloadView;
  readonly hoverMode: HoverDownloadMode;
  readonly hoverItems: readonly AggregatedDownload[];
}

export interface TimestampDownloads {
  readonly hasTelemetry: boolean;
  readonly items: readonly AggregatedDownload[];
}

interface MutableHostContrib {
  readonly hostId: string;
  readonly label: string;
  readonly colorVar: string;
  rxBps: number;
  cachedBps: number;
  rxBytes: number;
  cachedBytes: number;
}

interface MutableAgg {
  readonly resource: string;
  rxBps: number;
  cachedBps: number;
  peakRxBps: number;
  rxBytes: number;
  cachedBytes: number;
  requests: number;
  source?: NetworkResourceSource;
  readonly hosts: Map<string, MutableHostContrib>;
}

const SOURCE_LABELS: Record<NetworkResourceSource, string> = {
  "url-cache": "URL cache",
  "apt-cache": "APT cache",
  "actions-cache": "Actions cache",
  proxy: "Proxy",
  snapshot: "Host fetch",
};

export function sourceLabel(source: NetworkResourceSource | undefined): string | undefined {
  return source === undefined ? undefined : SOURCE_LABELS[source];
}

export function cacheShareText(rx: number, cached: number): string | undefined {
  if (cached <= 0) return undefined;
  if (rx <= 0) return "cached";
  const share = Math.round((100 * cached) / (rx + cached));
  return share > 0 ? `${String(share)}% cached` : undefined;
}

export function primaryMetric(item: AggregatedDownload, useBytes: boolean): number {
  if (useBytes) return item.rxBytes > 0 ? item.rxBytes : item.cachedBytes;
  return item.rxBps > 0 ? item.rxBps : item.cachedBps;
}

function colorVarFor(index: number): string {
  return seriesColorVar(index);
}

function addContribution(
  map: Map<string, MutableAgg>,
  host: HostInfo,
  colorVar: string,
  entry: NetworkResource,
  rxBps: number,
  cachedBps: number,
  rxBytes: number,
  cachedBytes: number,
): void {
  if (rxBps <= 0 && cachedBps <= 0 && rxBytes <= 0 && cachedBytes <= 0) return;
  let agg = map.get(entry.resource);
  if (agg === undefined) {
    agg = {
      resource: entry.resource,
      rxBps: 0,
      cachedBps: 0,
      peakRxBps: 0,
      rxBytes: 0,
      cachedBytes: 0,
      requests: 0,
      ...(entry.source === undefined ? {} : { source: entry.source }),
      hosts: new Map(),
    };
    map.set(entry.resource, agg);
  }
  if (agg.source === undefined && entry.source !== undefined) agg.source = entry.source;
  agg.rxBps += rxBps;
  agg.cachedBps += cachedBps;
  agg.peakRxBps = Math.max(agg.peakRxBps, entry.rxBps);
  agg.rxBytes += rxBytes;
  agg.cachedBytes += cachedBytes;
  agg.requests += entry.requests ?? 0;

  let hc = agg.hosts.get(host.id);
  if (hc === undefined) {
    hc = {
      hostId: host.id,
      label: host.label,
      colorVar,
      rxBps: 0,
      cachedBps: 0,
      rxBytes: 0,
      cachedBytes: 0,
    };
    agg.hosts.set(host.id, hc);
  }
  hc.rxBps += rxBps;
  hc.cachedBps += cachedBps;
  hc.rxBytes += rxBytes;
  hc.cachedBytes += cachedBytes;
}

function finalizeView(
  map: Map<string, MutableAgg>,
  hasTelemetry: boolean,
  rankByBytes: boolean,
): DownloadView {
  const items: AggregatedDownload[] = [...map.values()].map((agg) => ({
    resource: agg.resource,
    rxBps: agg.rxBps,
    cachedBps: agg.cachedBps,
    peakRxBps: agg.peakRxBps,
    rxBytes: agg.rxBytes,
    cachedBytes: agg.cachedBytes,
    requests: agg.requests,
    ...(agg.source === undefined ? {} : { source: agg.source }),
    hosts: [...agg.hosts.values()].sort((a, b) =>
      rankByBytes
        ? b.rxBytes - a.rxBytes || b.cachedBytes - a.cachedBytes || a.label.localeCompare(b.label)
        : b.rxBps - a.rxBps || b.cachedBps - a.cachedBps || a.label.localeCompare(b.label),
    ),
  }));

  items.sort((a, b) =>
    rankByBytes
      ? b.rxBytes - a.rxBytes ||
        b.cachedBytes - a.cachedBytes ||
        b.peakRxBps - a.peakRxBps ||
        a.resource.localeCompare(b.resource)
      : b.rxBps - a.rxBps ||
        b.cachedBps - a.cachedBps ||
        b.requests - a.requests ||
        a.resource.localeCompare(b.resource),
  );

  let totalRxBps = 0;
  let totalCachedBps = 0;
  let totalRxBytes = 0;
  let totalCachedBytes = 0;
  for (const item of items) {
    totalRxBps += item.rxBps;
    totalCachedBps += item.cachedBps;
    totalRxBytes += item.rxBytes;
    totalCachedBytes += item.cachedBytes;
  }
  return { hasTelemetry, totalRxBps, totalCachedBps, totalRxBytes, totalCachedBytes, items };
}

function stepSeconds(list: readonly Sample[], index: number): number {
  const cur = list[index];
  const prev = list[index - 1];
  if (cur === undefined || prev === undefined) return DEFAULT_STEP_S;
  const dt = cur.ts - prev.ts;
  return dt > 0 && dt <= MAX_STEP_S ? dt : DEFAULT_STEP_S;
}

function aggregateLatestTick(
  hosts: readonly HostInfo[],
  samples: ReadonlyMap<string, readonly Sample[]>,
  now: number,
  colorIndex: (host: HostInfo) => number,
): DownloadView {
  const map = new Map<string, MutableAgg>();
  let hasTelemetry = false;
  for (const host of hosts) {
    const list = samples.get(host.id);
    if (list === undefined || list.length === 0) continue;
    const latest = list.at(-1);
    if (latest === undefined || now - latest.ts > LIVE_NOW_S) continue;
    const resources = latest.diagnostics?.netResources;
    if (resources === undefined) continue;
    hasTelemetry = true;
    const dt = stepSeconds(list, list.length - 1);
    const colorVar = colorVarFor(colorIndex(host));
    for (const entry of resources) {
      addContribution(
        map,
        host,
        colorVar,
        entry,
        entry.rxBps,
        entry.cachedBps,
        entry.rxBps * dt,
        entry.cachedBps * dt,
      );
    }
  }
  return finalizeView(map, hasTelemetry, false);
}

function aggregateRange(
  hosts: readonly HostInfo[],
  samples: ReadonlyMap<string, readonly Sample[]>,
  start: number,
  end: number,
  rankByBytes: boolean,
  colorIndex: (host: HostInfo) => number,
): DownloadView {
  const map = new Map<string, MutableAgg>();
  let hasTelemetry = false;
  for (const host of hosts) {
    const list = samples.get(host.id);
    if (list === undefined || list.length === 0) continue;
    const colorVar = colorVarFor(colorIndex(host));
    const inRange: { sample: Sample; dt: number }[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const s = list[i];
      if (s === undefined || s.ts < start || s.ts > end) continue;
      if (s.diagnostics?.netResources !== undefined) {
        hasTelemetry = true;
        inRange.push({ sample: s, dt: stepSeconds(list, i) });
      }
    }
    if (inRange.length === 0) continue;
    const totalDuration = inRange.reduce((sum, item) => sum + item.dt, 0) || DEFAULT_STEP_S;
    const perHost = new Map<
      string,
      {
        rxBytes: number;
        cachedBytes: number;
        peakRxBps: number;
        requests: number;
        source?: NetworkResourceSource;
      }
    >();
    for (const { sample, dt } of inRange) {
      const resources = sample.diagnostics?.netResources ?? [];
      for (const entry of resources) {
        let acc = perHost.get(entry.resource);
        if (acc === undefined) {
          acc = {
            rxBytes: 0,
            cachedBytes: 0,
            peakRxBps: 0,
            requests: 0,
            ...(entry.source === undefined ? {} : { source: entry.source }),
          };
          perHost.set(entry.resource, acc);
        }
        if (acc.source === undefined && entry.source !== undefined) acc.source = entry.source;
        acc.rxBytes += entry.rxBps * dt;
        acc.cachedBytes += entry.cachedBps * dt;
        acc.peakRxBps = Math.max(acc.peakRxBps, entry.rxBps);
        acc.requests += entry.requests ?? 0;
      }
    }
    for (const [resource, acc] of perHost) {
      const avgRxBps = acc.rxBytes / totalDuration;
      const avgCachedBps = acc.cachedBytes / totalDuration;
      addContribution(
        map,
        host,
        colorVar,
        {
          resource,
          rxBps: acc.peakRxBps,
          cachedBps: avgCachedBps,
          requests: acc.requests,
          ...(acc.source === undefined ? {} : { source: acc.source }),
        },
        avgRxBps,
        avgCachedBps,
        acc.rxBytes,
        acc.cachedBytes,
      );
    }
  }
  return finalizeView(map, hasTelemetry, rankByBytes);
}

/** Build live and active-window download summaries, optionally scoped to one host. */
export function summarizeNetworkDownloads(
  hosts: readonly HostInfo[],
  samples: ReadonlyMap<string, readonly Sample[]>,
  now: number,
  windowSeconds: number,
  hostId?: string,
): NetworkDownloadsSummary {
  const scopedHosts = hostId === undefined ? hosts : hosts.filter((h) => h.id === hostId);
  const indexOffset = (host: HostInfo): number => {
    const idx = hosts.findIndex((h) => h.id === host.id);
    return idx >= 0 ? idx : 0;
  };
  const latest = aggregateLatestTick(scopedHosts, samples, now, indexOffset);
  const recent = aggregateRange(
    scopedHosts,
    samples,
    now - LIVE_RECENT_S,
    now + 5,
    false,
    indexOffset,
  );
  const windowView = aggregateRange(
    scopedHosts,
    samples,
    now - windowSeconds,
    now + 5,
    true,
    indexOffset,
  );
  const hasTelemetry = latest.hasTelemetry || recent.hasTelemetry || windowView.hasTelemetry;

  if (!hasTelemetry) {
    return {
      hasTelemetry: false,
      live: latest,
      window: windowView,
      hoverMode: "unavailable",
      hoverItems: [],
    };
  }
  if (latest.items.length > 0) {
    return {
      hasTelemetry: true,
      live: latest,
      window: windowView,
      hoverMode: "live",
      hoverItems: latest.items,
    };
  }
  if (recent.items.length > 0) {
    return {
      hasTelemetry: true,
      live: recent,
      window: windowView,
      hoverMode: "recent",
      hoverItems: recent.items,
    };
  }
  if (windowView.items.length > 0) {
    return {
      hasTelemetry: true,
      live: recent,
      window: windowView,
      hoverMode: "window",
      hoverItems: windowView.items,
    };
  }
  return {
    hasTelemetry: true,
    live: recent,
    window: windowView,
    hoverMode: "idle",
    hoverItems: [],
  };
}

function nearestSample(list: readonly Sample[], timestamp: number, maxGapS: number): Sample | null {
  if (list.length === 0) return null;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const item = list[mid];
    if (item !== undefined && item.ts < timestamp) lo = mid + 1;
    else hi = mid;
  }
  const candidates = [list[lo - 1], list[lo]];
  let best: Sample | null = null;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const dist = Math.abs(candidate.ts - timestamp);
    if (dist <= maxGapS && dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/** Top network resources downloaded across hosts at one hovered chart timestamp. */
export function summarizeDownloadsAt(
  hosts: readonly HostInfo[],
  samples: ReadonlyMap<string, readonly Sample[]>,
  timestamp: number,
  maxGapS = 10,
): TimestampDownloads {
  const map = new Map<string, MutableAgg>();
  let hasTelemetry = false;
  hosts.forEach((host, idx) => {
    const list = samples.get(host.id);
    if (list === undefined) return;
    const sample = nearestSample(list, timestamp, maxGapS);
    const resources = sample?.diagnostics?.netResources;
    if (resources === undefined) return;
    hasTelemetry = true;
    const colorVar = colorVarFor(idx);
    for (const entry of resources) {
      addContribution(
        map,
        host,
        colorVar,
        entry,
        entry.rxBps,
        entry.cachedBps,
        entry.rxBps * DEFAULT_STEP_S,
        entry.cachedBps * DEFAULT_STEP_S,
      );
    }
  });
  const view = finalizeView(map, hasTelemetry, false);
  return { hasTelemetry: view.hasTelemetry, items: view.items };
}
