import { parseUtcTimestampMs } from "../time";
import { follow, type FeedOptions } from "../vendor/forge-events/client";
import type { Envelope, JobStep } from "../vendor/forge-events/types";
import type { ArtifactTransfer } from "./artifact-transfers";

interface JobFeed extends Pick<
  FeedOptions,
  "fetch" | "signal" | "headers" | "onError" | "onResync"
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

interface LogChunk {
  offset: number;
  data: string;
  dropped?: number | null;
}
interface LogPage {
  next: number;
  eof: boolean;
  chunks: LogChunk[];
  artifact_transfers?: ArtifactTransfer[];
}

export async function readLogs(
  load: (path: string) => Promise<Response>,
  job: number,
  from: number,
  append: (text: string) => void,
): Promise<{ next: number; eof: boolean; artifact_transfers?: ArtifactTransfer[] }> {
  const response = await load(`/jobs/${String(job)}/log?from=${String(from)}`);
  if (!response.ok) throw new Error(`Stored logs unavailable (HTTP ${String(response.status)}).`);
  const page = (await response.json()) as LogPage;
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
