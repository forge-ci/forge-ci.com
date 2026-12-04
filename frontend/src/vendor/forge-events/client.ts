// A small SSE client for the forge-events feed. Hand-written; the types it
// uses are generated (types.ts).
//
// - Resumes with `Last-Event-ID` (the envelope ULID) after a dropped
//   connection, so a reconnect only replays what was missed.
// - A `resync` event means the server could not replay everything: the
//   caller refetches state (`onResync`) and keeps following the feed.
// - A kind this version does not know is skipped (`onUnknown`), never an
//   error: within a major `v` producers may add kinds.

import { fetchWithTimeout, yieldToMain } from "../../async-runtime";
import { KNOWN_KINDS, type Envelope, type Kind } from "./types.js";

export interface FeedOptions {
  /** Called for every event of a known kind, `resync` included. */
  onEvent: (event: Envelope) => void;
  /** The server dropped `skipped` events: refetch state over the API. */
  onResync?: (skipped: number) => void;
  onSnapshot?: (payload: string) => void;
  /** An event of a kind this version does not know (already skipped). */
  onUnknown?: (raw: {
    kind: string;
    data: unknown;
    id?: string;
    jobId: unknown;
    timestamp: unknown;
  }) => void;
  /** A connection failed; the client retries after `retryMs`. */
  onError?: (error: unknown) => void;
  /** Resume after this event id. */
  lastEventId?: string;
  /** Extra request headers, e.g. `Authorization`. */
  headers?: Record<string, string>;
  /** Initial reconnect delay; the server's `retry:` field overrides it. */
  retryMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

const known: ReadonlySet<string> = new Set(KNOWN_KINDS);

export function isKnownKind(kind: string): kind is Kind {
  return known.has(kind);
}

/** Dispatches one SSE `data:` payload; returns the event id it carried. */
export function dispatch(payload: string, options: FeedOptions): string | undefined {
  const raw = JSON.parse(payload) as {
    kind?: unknown;
    data?: unknown;
    id?: unknown;
    v?: unknown;
    job_id?: unknown;
    ts?: unknown;
  };
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (raw.v !== 1 || !isKnownKind(kind)) {
    options.onUnknown?.({
      kind,
      data: raw.data,
      jobId: raw.job_id,
      timestamp: raw.ts,
      ...(id === undefined ? {} : { id }),
    });
    return id;
  }
  const event = raw as Envelope;
  if (event.kind === "resync") {
    options.onResync?.(event.data.skipped);
  }
  options.onEvent(event);
  return id;
}

/** Parses SSE frames out of `buffer`; returns the unconsumed tail. */
export function parseFrames(
  buffer: string,
  frame: (data: string, id: string | undefined, retry: number | undefined, event?: string) => void,
): string {
  const blocks = buffer.replace(/\r\n?/g, "\n").split("\n\n");
  const tail = blocks.pop() ?? "";
  for (const block of blocks) {
    const data: string[] = [];
    let id: string | undefined;
    let retry: number | undefined;
    let event: string | undefined;
    for (const line of block.split("\n")) {
      if (line === "" || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
      else if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
    }
    frame(data.join("\n"), id, retry, event);
  }
  return tail;
}

const FRAME_YIELD_INTERVAL = 128;
const FRAME_BUDGET_MS = 8;

interface ParsedFrame {
  readonly data: string;
  readonly id: string | undefined;
  readonly retry: number | undefined;
  readonly event: string | undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = globalThis.setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Follows the feed at `url` until `signal` aborts. */
export async function follow(url: string, options: FeedOptions): Promise<void> {
  let lastEventId = options.lastEventId;
  let retryMs = options.retryMs ?? 1000;
  const isAborted = (): boolean => options.signal?.aborted === true;
  while (!isAborted()) {
    try {
      const headers: Record<string, string> = { Accept: "text/event-stream", ...options.headers };
      if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
      const response =
        options.fetch !== undefined
          ? await options.fetch(url, { headers, signal: options.signal ?? null })
          : await fetchWithTimeout(url, {
              headers,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
      if (!response.ok || !response.body) throw new Error(`feed: HTTP ${String(response.status)}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let streamDone = false;
      let sliceStart = performance.now();
      let sinceYield = 0;
      try {
        for (;;) {
          if (isAborted()) return;
          const readStart = performance.now();
          const { value, done } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }
          if (performance.now() - readStart >= 1) {
            sliceStart = performance.now();
            sinceYield = 0;
          }
          const frames: ParsedFrame[] = [];
          buffer = parseFrames(buffer + value, (data, id, retry, event) => {
            frames.push({ data, id, retry, event });
          });
          for (let i = 0; i < frames.length; i += 1) {
            if (isAborted()) return;
            const frame = frames[i];
            if (frame === undefined) continue;
            if (frame.retry !== undefined) retryMs = frame.retry;
            if (frame.event === "snapshot") {
              options.onSnapshot?.(frame.data);
            } else if (frame.data !== "") {
              const eventId = dispatch(frame.data, options) ?? frame.id;
              if (eventId !== undefined && (lastEventId === undefined || eventId > lastEventId))
                lastEventId = eventId;
            }
            sinceYield += 1;
            if (
              i + 1 < frames.length &&
              (sinceYield >= FRAME_YIELD_INTERVAL ||
                performance.now() - sliceStart >= FRAME_BUDGET_MS)
            ) {
              await yieldToMain(options.signal);
              if (isAborted()) return;
              sliceStart = performance.now();
              sinceYield = 0;
            }
          }
          if (
            sinceYield >= FRAME_YIELD_INTERVAL ||
            performance.now() - sliceStart >= FRAME_BUDGET_MS
          ) {
            await yieldToMain(options.signal);
            if (isAborted()) return;
            sliceStart = performance.now();
            sinceYield = 0;
          }
        }
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => undefined);
        }
      }
    } catch (error) {
      if (isAborted()) return;
      options.onError?.(error);
    }
    if (isAborted()) return;
    await sleepAbortable(retryMs, options.signal);
  }
}
