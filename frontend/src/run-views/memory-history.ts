import {
  formatDateTime,
  formatDateTimeTooltip,
  formatLocalDay,
  parseUtcTimestampMs,
} from "../time";
import { parseFrames } from "../vendor/forge-events/client";
import { element, href, link } from "./views";

export interface MemoryEvent {
  id?: string;
  v?: number;
  kind?: string;
  org?: string;
  repo?: string;
  host?: string;
  run_id?: number;
  run_attempt?: number;
  job_id?: number;
  ts?: string;
  data?: {
    current_mib?: number;
    expected_mib?: number;
    mem_max_mib?: number;
    rss_bytes?: number;
    limit_bytes?: number;
  };
}

export type Load = (path: string) => Promise<Response>;

export interface Incident {
  kind: "suspension" | "oom";
  event: MemoryEvent;
  day: string;
}

export function memoryIncident(event: MemoryEvent): Incident | undefined {
  const kind = ["vm.suspended", "job.suspended", "node.job.suspended"].includes(event.kind ?? "")
    ? "suspension"
    : event.kind === "vm.oom" || event.kind === "node.vm.oom"
      ? "oom"
      : undefined;
  if (!kind) return undefined;
  const time = parseUtcTimestampMs(event.ts);
  if (time === null) return undefined;
  return { kind, event, day: formatLocalDay(time) };
}

export async function readMemoryHistory(
  org: string | undefined,
  load: Load,
  observe: (event: MemoryEvent) => void,
): Promise<void> {
  const response = await load("/events");
  if (!response.ok || !response.body)
    throw new Error(`Signal memory events unavailable (HTTP ${String(response.status)}).`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const seenIncidents = new Set<string>();
  let buffer = "";
  let idle: number | undefined;
  try {
    for (;;) {
      // Signal tails live events after replay. Take a snapshot after one second without a chunk.
      const caughtUp = new Promise<undefined>((resolve) => {
        idle = window.setTimeout(resolve, 1000);
      });
      const chunk = await Promise.race([reader.read(), caughtUp]);
      clearTimeout(idle);
      if (chunk === undefined || chunk.done) break;
      buffer = parseFrames(buffer + decoder.decode(chunk.value, { stream: true }), (payload) => {
        if (!payload) return;
        const event = JSON.parse(payload) as MemoryEvent;
        if (event.kind === "resync")
          throw new Error("Signal could not replay the memory history. Retry this view.");
        if (event.v !== 1 || event.org !== org) return;
        if (event.id !== undefined && memoryIncident(event)) {
          if (seenIncidents.has(event.id)) return;
          seenIncidents.add(event.id);
        }
        observe(event);
      });
    }
  } finally {
    clearTimeout(idle);
    await reader.cancel();
  }
}

export function incidentSources(org: string, incidents: Incident[]): HTMLUListElement {
  const list = element("ul");
  for (const { event } of incidents) {
    const { repo, run_id: run, run_attempt: attempt, job_id: job } = event;
    const item = element("li");
    const parsedMs = parseUtcTimestampMs(event.ts);
    const timeEl = element("time", parsedMs === null ? (event.ts ?? "") : formatDateTime(parsedMs));
    if (event.ts !== undefined) timeEl.dateTime = event.ts;
    if (parsedMs !== null) timeEl.title = formatDateTimeTooltip(parsedMs);
    if (
      typeof repo === "string" &&
      repo !== "" &&
      typeof run === "number" &&
      typeof attempt === "number"
    ) {
      const path = [org, repo, String(run)];
      if (typeof job === "number") path.push(String(job));
      const label = `${repo} / run ${String(run)}${typeof job === "number" ? ` · job ${String(job)}` : ""}`;
      item.append(link(label, href(path, attempt)), " · ", timeEl);
    } else {
      item.append(timeEl, " · Run unavailable");
    }
    list.append(item);
  }
  return list;
}
