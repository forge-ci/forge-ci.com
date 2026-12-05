import type { DiagnosticRow } from "../app/run-views/activity";
import { formatDateTime, parseUtcTimestampMs } from "../time";
import type { Envelope } from "../vendor/forge-events/types";

function describe(event: Envelope): string | undefined {
  const target = event.host ?? event.scope ?? "Fleet";
  switch (event.kind) {
    case "job.assigned":
      return `Runner assigned: ${event.data.runner}`;
    case "route.decision":
      return `Routing: ${event.data.pool} · ${event.data.reason}`;
    case "node.health":
      return `${target}: ${event.data.status}${event.data.detail !== undefined && event.data.detail !== null && event.data.detail !== "" ? ` · ${event.data.detail}` : ""}`;
    case "hold.on": {
      const untilRaw = event.data.until;
      const untilMs = parseUtcTimestampMs(untilRaw);
      const untilLabel =
        untilMs !== null
          ? formatDateTime(untilMs)
          : untilRaw !== undefined && untilRaw !== null && untilRaw !== ""
            ? untilRaw
            : "No expiry";
      return `${target}: Hold on · ${event.data.reason} · ${untilLabel}`;
    }
    case "hold.off":
      return `${target}: Hold lifted`;
    case "vm.booted":
      return `${target}: VM booted · Image ${event.data.image}`;
    case "vm.suspended":
      return `${target}: VM suspended`;
    case "vm.resumed":
      return `${target}: VM resumed`;
    case "vm.oom":
      return `${target}: VM out of memory · ${String(event.data.rss_bytes)} of ${String(event.data.limit_bytes)} bytes`;
    case "seed.promoted":
      return `Seed promoted: ${event.data.seed} · ${event.data.digest}`;
    case "policy.changed":
      return `Policy changed: ${event.data.policy} · Revision ${String(event.data.revision)}`;
    case "toggle.set":
      return `Toggle ${event.data.name}: ${event.data.value ? "On" : "Off"}`;
    case "vm.destroyed":
      return `${target}: VM destroyed · ${event.data.reason}`;
    case "job.completed":
    case "job.log":
    case "job.queued":
    case "job.started":
    case "job.step":
    case "mem.sample":
    case "resync":
      return undefined;
  }
}

/** The row for `event`, or `undefined` when the event is not worth showing. */
export function diagnosticRow(event: Envelope): DiagnosticRow | undefined {
  const description = describe(event);
  return description === undefined ? undefined : { id: event.id, ts: event.ts, description };
}

const MAX_ROWS = 50;

/** `rows` with `row` in front, keeping the newest fifty. */
export function withDiagnostic(
  rows: readonly DiagnosticRow[],
  row: DiagnosticRow,
): readonly DiagnosticRow[] {
  return [row, ...rows].slice(0, MAX_ROWS);
}
