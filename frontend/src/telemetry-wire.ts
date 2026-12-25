// The binary boundary of the dashboard: forge.telemetry.v1 bytes in, decoded messages out
// (#230). `/api/v2/history` is fetched here and `/api/v2/stream` frames are decoded here;
// everything past this module works on typed messages.

import { fromBinary } from "@bufbuild/protobuf";
import { base64Decode } from "@bufbuild/protobuf/wire";

import { fetchHistory, observeBuildHeader, responseStreamVersion, type History } from "./api";
import type { StreamDecision, StreamEvent, StreamVersion } from "./app/stream/version";
import { fetchWithTimeout } from "./async-runtime";
import {
  ColumnarHistoryResponseSchema,
  StreamFrameSchema,
  type ColumnarHistoryResponse,
  type StreamFrame,
} from "./generated/telemetry_pb";

export const PROTOBUF_MEDIA_TYPE = "application/x-protobuf";
export const HISTORY_V2_PATH = "/api/v2/history";
export const STREAM_V2_PATH = "/api/v2/stream";
/** The JSON stream every server has; the fallback of `STREAM_V2_PATH`. */
export const STREAM_V1_PATH = "/api/stream";
/** Name of the server-sent event that carries one base64 `StreamFrame`. */
export const FRAME_EVENT = "frame";

// A server without the endpoint answers 404, one that cannot produce Protobuf 406 or 501.
const UNSUPPORTED_STATUS = new Set([404, 406, 501]);

export type ColumnarHistoryResult =
  | {
      readonly supported: true;
      readonly history: ColumnarHistoryResponse;
      readonly version: StreamVersion | null;
    }
  /** The server has no Protobuf history: load JSON `/api/history` instead. */
  | { readonly supported: false };

/**
 * Fetch and decode `/api/v2/history`. A server that does not serve it (404, 406 or 501, or
 * a reply that is not Protobuf, such as a static host's HTML fallback page) is reported as
 * unsupported, not as an error. Any other failure throws.
 */
export async function fetchColumnarHistory(
  seconds: number,
  signal?: AbortSignal,
): Promise<ColumnarHistoryResult> {
  const path = `${HISTORY_V2_PATH}?seconds=${String(seconds)}`;
  const response = await fetchWithTimeout(path, {
    headers: { Accept: PROTOBUF_MEDIA_TYPE },
    ...(signal === undefined ? {} : { signal }),
  });
  observeBuildHeader(response);
  if (UNSUPPORTED_STATUS.has(response.status)) return { supported: false };
  if (!response.ok) throw new Error(`${path}: HTTP ${String(response.status)}`);
  const mediaType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim();
  if (mediaType?.toLowerCase() !== PROTOBUF_MEDIA_TYPE) return { supported: false };
  const body = new Uint8Array(await response.arrayBuffer());
  return {
    supported: true,
    history: fromBinary(ColumnarHistoryResponseSchema, body),
    version: responseStreamVersion(response),
  };
}

export type TelemetryHistory =
  | {
      readonly format: "protobuf";
      readonly history: ColumnarHistoryResponse;
      readonly version: StreamVersion | null;
    }
  | {
      readonly format: "json";
      readonly history: History;
      readonly version: StreamVersion | null;
      /**
       * Why the Protobuf history was not used: the server does not serve it, the request
       * or its decoding failed, or the caller did not ask for it.
       */
      readonly protobuf: "unsupported" | "failed" | "skipped";
    };

/**
 * The history window, as Protobuf when the server serves it and as legacy JSON
 * `/api/history` otherwise. A Protobuf failure is reported to `onProtobufError` and also
 * ends in the JSON history, so a bad reply cannot leave the dashboard without charts.
 */
export async function fetchTelemetryHistory(
  seconds: number,
  signal: AbortSignal | undefined,
  options: {
    readonly protobuf: boolean;
    readonly onProtobufError?: (error: unknown) => void;
  },
): Promise<TelemetryHistory> {
  let protobuf: "unsupported" | "failed" | "skipped" = "skipped";
  if (options.protobuf) {
    try {
      const result = await fetchColumnarHistory(seconds, signal);
      if (result.supported) return { format: "protobuf", ...result };
      protobuf = "unsupported";
    } catch (error: unknown) {
      if (signal?.aborted === true) throw error;
      options.onProtobufError?.(error);
      protobuf = "failed";
    }
  }
  const { version, ...history } = await fetchHistory(seconds, signal);
  return { format: "json", history, version, protobuf };
}

/** Decode the `data:` of one `frame` event. Throws on bytes that are not a `StreamFrame`. */
export function decodeStreamFrame(data: string): StreamFrame {
  return fromBinary(StreamFrameSchema, base64Decode(data));
}

/**
 * Runs `/api/v2/stream` frames through the page's stream version reducer.
 *
 * The Protobuf stream has no snapshot event: a connection starts with every host's cold
 * state and newest sample, all under one cursor, and each later published event may be
 * several frames (the sample, then its changed cold blocks) that share a cursor. So the
 * first frame after a connection opens is reduced as the snapshot, and a frame with the
 * cursor of the frame before it takes that frame's verdict instead of being dropped as a
 * duplicate.
 */
export class StreamFrameGate {
  private opening = true;
  private lastId: string | null = null;
  private lastDecision: StreamDecision | null = null;

  /** The connection (re)opened: its next frame starts a new snapshot. */
  opened(): void {
    this.opening = true;
    this.lastId = null;
    this.lastDecision = null;
  }

  admit(
    eventId: string,
    kind: "sample" | "gitops",
    receive: (event: StreamEvent) => StreamDecision,
  ): StreamDecision {
    if (this.lastDecision !== null && eventId === this.lastId) {
      // The reset and the history reload of a group happen once, on its first frame.
      return { ...this.lastDecision, resetSamples: false, reloadHistory: false };
    }
    const decision = receive({ kind: this.opening ? "snapshot" : kind, id: eventId });
    this.opening = false;
    this.lastId = eventId;
    this.lastDecision = decision;
    return decision;
  }
}
