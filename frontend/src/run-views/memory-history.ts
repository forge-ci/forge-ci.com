import * as v from "valibot";

import { parseValidatedJson } from "../api-validate";
import { yieldToMain } from "../async-runtime";
import {
  formatDateTime,
  formatDateTimeTooltip,
  formatLocalDay,
  parseUtcTimestampMs,
} from "../time";
import { parseFrames } from "../vendor/forge-events/client";
import { element, href, link } from "./views";

export const MAX_REPLAY_MS = 10_000;
export const MAX_REPLAY_EVENTS = 50_000;
export const MAX_PEAKS = 10_000;
export const MAX_INCIDENTS = 2_000;
export const IDLE_SNAPSHOT_MS = 1_000;
const YIELD_BUDGET_MS = 8;

const MemoryEventSchema = v.object({
  id: v.optional(v.string()),
  v: v.optional(v.number()),
  kind: v.optional(v.string()),
  org: v.optional(v.string()),
  repo: v.optional(v.string()),
  host: v.optional(v.string()),
  run_id: v.optional(v.number()),
  run_attempt: v.optional(v.number()),
  job_id: v.optional(v.number()),
  ts: v.optional(v.string()),
  data: v.optional(
    v.object({
      current_mib: v.optional(v.number()),
      expected_mib: v.optional(v.number()),
      mem_max_mib: v.optional(v.number()),
      rss_bytes: v.optional(v.number()),
      limit_bytes: v.optional(v.number()),
    }),
  ),
});

export type MemoryEvent = v.InferOutput<typeof MemoryEventSchema>;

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

export interface ReadMemoryHistoryOptions {
  readonly signal?: AbortSignal;
  readonly maxReplayMs?: number;
  readonly maxReplayEvents?: number;
  readonly maxPeaks?: number;
  readonly maxIncidents?: number;
  readonly idleMs?: number;
}

interface PeakRecord {
  readonly mib: number;
  readonly seq: number;
  readonly event: MemoryEvent;
}

interface ReplayState {
  readonly maxPeaks: number;
  readonly maxIncidents: number;
  readonly seenIncidents: Set<string>;
  readonly incidents: MemoryEvent[];
  readonly peaks: Map<string, PeakRecord>;
  readonly bootEvents: Map<string, MemoryEvent>;
  readonly others: MemoryEvent[];
  seq: number;
}

function createReplayState(maxPeaks: number, maxIncidents: number): ReplayState {
  return {
    maxPeaks,
    maxIncidents,
    seenIncidents: new Set<string>(),
    incidents: [],
    peaks: new Map<string, PeakRecord>(),
    bootEvents: new Map<string, MemoryEvent>(),
    others: [],
    seq: 0,
  };
}

function prunePeaks(peaks: Map<string, PeakRecord>, maxPeaks: number): void {
  if (peaks.size <= maxPeaks) return;
  const kept = [...peaks.entries()]
    .sort((a, b) => b[1].mib - a[1].mib || b[1].seq - a[1].seq)
    .slice(0, maxPeaks);
  peaks.clear();
  for (const [key, record] of kept) peaks.set(key, record);
}

function recordIncident(event: MemoryEvent, state: ReplayState): void {
  if (event.id !== undefined) {
    if (state.seenIncidents.has(event.id)) return;
    state.seenIncidents.add(event.id);
    if (state.seenIncidents.size > state.maxIncidents) {
      const oldest = state.seenIncidents.values().next().value;
      if (oldest !== undefined) state.seenIncidents.delete(oldest);
    }
  }
  state.incidents.push(event);
  if (state.incidents.length > state.maxIncidents * 2) {
    state.incidents.splice(0, state.incidents.length - state.maxIncidents);
  }
}

function recordPeakSample(event: MemoryEvent, state: ReplayState): void {
  const data = event.data;
  const mib = data?.current_mib ?? (data?.rss_bytes ?? Number.NaN) / 1048576;
  if (typeof event.job_id !== "number" || !Number.isFinite(mib) || mib < 0) return;
  const key = `${event.repo ?? ""}\0${String(event.job_id)}`;
  const existing = state.peaks.get(key);
  if (existing !== undefined && existing.mib >= mib) return;
  state.seq += 1;
  state.peaks.set(key, { mib, seq: state.seq, event });
  const slack = Math.max(64, Math.floor(state.maxPeaks / 4));
  if (state.peaks.size > state.maxPeaks + slack) {
    prunePeaks(state.peaks, state.maxPeaks);
  }
}

function recordBootEvent(event: MemoryEvent, state: ReplayState): void {
  if (typeof event.job_id !== "number") return;
  const key = `${event.repo ?? ""}\0${String(event.job_id)}`;
  state.bootEvents.delete(key);
  state.bootEvents.set(key, event);
  if (state.bootEvents.size > state.maxPeaks) {
    const oldest = state.bootEvents.keys().next().value;
    if (oldest !== undefined) state.bootEvents.delete(oldest);
  }
}

function recordReplayEvent(payload: string, org: string | undefined, state: ReplayState): void {
  const event = parseValidatedJson(payload, MemoryEventSchema, "memory event");
  if (event.kind === "resync") {
    throw new Error("Signal could not replay the memory history. Retry this view.");
  }
  if (event.v !== 1 || event.org !== org) return;
  if (memoryIncident(event) !== undefined) {
    recordIncident(event, state);
    return;
  }
  if (event.kind === "node.mem.sample" || event.kind === "mem.sample") {
    recordPeakSample(event, state);
    return;
  }
  if (event.kind === "vm.booted" || event.kind === "node.vm.booted") {
    recordBootEvent(event, state);
    return;
  }
  state.others.push(event);
  if (state.others.length > state.maxIncidents * 2) {
    state.others.splice(0, state.others.length - state.maxIncidents);
  }
}

function emitReplayState(state: ReplayState, observe: (event: MemoryEvent) => void): void {
  prunePeaks(state.peaks, state.maxPeaks);
  for (const event of state.bootEvents.values()) observe(event);
  const orderedPeaks = [...state.peaks.values()].sort((a, b) => a.seq - b.seq);
  for (const record of orderedPeaks) observe(record.event);
  const retainedIncidents =
    state.incidents.length > state.maxIncidents
      ? state.incidents.slice(-state.maxIncidents)
      : state.incidents;
  for (const event of retainedIncidents) observe(event);
  const retainedOthers =
    state.others.length > state.maxIncidents
      ? state.others.slice(-state.maxIncidents)
      : state.others;
  for (const event of retainedOthers) observe(event);
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

async function readNextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array> | undefined> {
  if (isAborted(signal)) return undefined;
  let timer: number | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<undefined>((resolve) => {
    timer = window.setTimeout(() => {
      resolve(undefined);
    }, waitMs);
    if (signal !== undefined) {
      onAbort = (): void => {
        resolve(undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), stop]);
  } finally {
    window.clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

interface ReplayLimits {
  readonly deadline: number;
  readonly maxReplayEvents: number;
  readonly signal: AbortSignal | undefined;
}

async function processPayloads(
  payloads: readonly string[],
  org: string | undefined,
  state: ReplayState,
  limits: ReplayLimits,
): Promise<{ readonly processed: number; readonly stopped: boolean }> {
  let processed = 0;
  let sliceStart = performance.now();
  for (let i = 0; i < payloads.length; i += 1) {
    if (
      isAborted(limits.signal) ||
      processed >= limits.maxReplayEvents ||
      performance.now() >= limits.deadline
    ) {
      return { processed, stopped: true };
    }
    const payload = payloads[i];
    if (payload === undefined) continue;
    processed += 1;
    recordReplayEvent(payload, org, state);
    if (i + 1 < payloads.length && performance.now() - sliceStart >= YIELD_BUDGET_MS) {
      await yieldToMain(limits.signal);
      sliceStart = performance.now();
    }
  }
  return { processed, stopped: false };
}

interface ReplayConfig {
  readonly signal: AbortSignal | undefined;
  readonly maxReplayMs: number;
  readonly maxReplayEvents: number;
  readonly maxPeaks: number;
  readonly maxIncidents: number;
  readonly idleMs: number;
}

function resolveReplayConfig(options?: ReadMemoryHistoryOptions): ReplayConfig {
  return {
    signal: options?.signal,
    maxReplayMs: options?.maxReplayMs ?? MAX_REPLAY_MS,
    maxReplayEvents: options?.maxReplayEvents ?? MAX_REPLAY_EVENTS,
    maxPeaks: Math.max(1, options?.maxPeaks ?? MAX_PEAKS),
    maxIncidents: Math.max(1, options?.maxIncidents ?? MAX_INCIDENTS),
    idleMs: options?.idleMs ?? IDLE_SNAPSHOT_MS,
  };
}

async function consumeMemoryStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  org: string | undefined,
  state: ReplayState,
  config: ReplayConfig,
): Promise<boolean> {
  const decoder = new TextDecoder();
  const deadline = performance.now() + config.maxReplayMs;
  let buffer = "";
  let eventCount = 0;
  for (;;) {
    const remainingMs = deadline - performance.now();
    if (isAborted(config.signal) || eventCount >= config.maxReplayEvents || remainingMs <= 0) {
      return false;
    }
    const waitMs = Math.min(config.idleMs, Math.max(0, remainingMs));
    const chunk = await readNextChunk(reader, waitMs, config.signal);
    if (chunk === undefined) return false;
    if (chunk.done) return true;
    const payloads: string[] = [];
    buffer = parseFrames(buffer + decoder.decode(chunk.value, { stream: true }), (payload) => {
      if (payload !== "") payloads.push(payload);
    });
    const result = await processPayloads(payloads, org, state, {
      deadline,
      maxReplayEvents: config.maxReplayEvents - eventCount,
      signal: config.signal,
    });
    eventCount += result.processed;
    if (result.stopped) return false;
  }
}

export async function readMemoryHistory(
  org: string | undefined,
  load: Load,
  observe: (event: MemoryEvent) => void,
  options?: ReadMemoryHistoryOptions,
): Promise<void> {
  const config = resolveReplayConfig(options);
  if (isAborted(config.signal)) return;

  const response = await load("/events");
  if (!response.ok || response.body === null) {
    throw new Error(`Signal memory events unavailable (HTTP ${String(response.status)}).`);
  }
  const reader = response.body.getReader();
  const state = createReplayState(config.maxPeaks, config.maxIncidents);
  let streamDone = false;
  try {
    streamDone = await consumeMemoryStream(reader, org, state, config);
  } finally {
    if (!streamDone) {
      await reader.cancel().catch(() => undefined);
    }
  }
  if (!isAborted(config.signal)) {
    emitReplayState(state, observe);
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
