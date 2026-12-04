import { parseUtcTimestampMs } from "../time";
import { follow, type FeedOptions } from "../vendor/forge-events/client";
import type { Envelope, JobStep } from "../vendor/forge-events/types";
import * as v from "valibot";

import { readResponseJsonValidated } from "../api-validate";
import type { ArtifactTransfer } from "./artifact-transfers";

interface JobFeed extends Pick<
  FeedOptions,
  "fetch" | "signal" | "headers" | "onError" | "onResync" | "onSnapshot"
> {
  onDiagnostic?: (event: Envelope) => void;
  onLine?: (step: number | undefined, line: string) => void;
  onStep?: (step: JobStep) => void;
  onMemory?: (time: number, mib: number) => void;
  onConnect?: () => void;
}

export function watchJob(url: string, job: number | undefined, options: JobFeed): Promise<void> {
  let step: number | undefined;
  let lastId = "";
  const doFetch = options.fetch ?? fetch;
  return follow(url, {
    ...options,
    fetch: async (input, init) => {
      const response = await doFetch(input, init);
      if (response.ok) options.onConnect?.();
      return response;
    },
    onUnknown: ({ kind, data, id, jobId, timestamp }) => {
      if (
        job === undefined ||
        kind !== "node.mem.sample" ||
        jobId !== job ||
        id === undefined ||
        id <= lastId ||
        typeof timestamp !== "string" ||
        typeof data !== "object" ||
        data === null ||
        !("current_mib" in data) ||
        typeof data.current_mib !== "number"
      )
        return;
      lastId = id;
      options.onMemory?.(parseUtcTimestampMs(timestamp) ?? Number.NaN, data.current_mib);
    },
    onEvent: (event) => {
      if (event.kind === "resync") {
        lastId = event.id;
        step = undefined;
        return;
      }
      if (event.id <= lastId) return;
      if (job === undefined) {
        if (event.job_id !== undefined && event.job_id !== null) return;
      } else if (event.job_id !== job) return;
      lastId = event.id;
      options.onDiagnostic?.(event);
      if (event.kind === "job.step") {
        if (event.data.status === "started") step = event.data.number;
        else if (step === event.data.number) step = undefined;
        options.onStep?.(event.data);
      } else if (event.kind === "job.log") {
        options.onLine?.(step, event.data.text);
      } else if (event.kind === "mem.sample") {
        options.onMemory?.(
          parseUtcTimestampMs(event.ts) ?? Number.NaN,
          event.data.rss_bytes / 1048576,
        );
      }
    },
  });
}

const ArtifactTransferSchema = v.object({
  mode: v.string(),
  key: v.optional(v.string()),
  handoff_ms: v.optional(v.number()),
  bytes: v.optional(v.number()),
  sha256_ok: v.optional(v.boolean()),
  action: v.optional(v.string()),
  status: v.optional(v.string()),
});

const LogChunkSchema = v.object({
  offset: v.number(),
  data: v.string(),
  dropped: v.optional(v.nullable(v.number())),
});

const LogPageSchema = v.object({
  next: v.number(),
  eof: v.boolean(),
  chunks: v.array(LogChunkSchema),
  artifact_transfers: v.optional(v.array(ArtifactTransferSchema)),
});

export async function readLogs(
  load: (path: string) => Promise<Response>,
  job: number,
  from: number,
  append: (text: string) => void,
): Promise<{ next: number; eof: boolean; artifact_transfers?: ArtifactTransfer[] | undefined }> {
  const response = await load(`/jobs/${String(job)}/log?from=${String(from)}`);
  if (!response.ok) throw new Error(`Stored logs unavailable (HTTP ${String(response.status)}).`);
  const page = await readResponseJsonValidated(response, LogPageSchema, `/jobs/${String(job)}/log`);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  for (const chunk of page.chunks) {
    const bytes = encoder.encode(chunk.data);
    if (chunk.offset > from) append(`\n[${String(chunk.offset - from)} bytes missing]\n`);
    else if (chunk.offset === from && (chunk.dropped ?? 0) > 0) append("\n[Log output dropped]\n");
    append(decoder.decode(bytes.subarray(Math.max(0, from - chunk.offset))));
    from = Math.max(from, chunk.offset + bytes.length);
  }
  return page;
}
