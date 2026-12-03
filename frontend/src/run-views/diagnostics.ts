import { formatDateTime, formatDateTimeTooltip, parseUtcTimestampMs } from "../time";
import type { Envelope } from "../vendor/forge-events/types";
import { element } from "./views";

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

export function diagnostics(parent: HTMLElement, title: string): (event: Envelope) => void {
  const panel = element("section");
  const heading = element("h2", title);
  const rows = element("ol");
  panel.hidden = true;
  panel.append(heading, rows);
  parent.append(panel);
  return (event) => {
    const description = describe(event);
    if (description === undefined) return;
    const row = element("li");
    const parsedMs = parseUtcTimestampMs(event.ts);
    const time = element("time", parsedMs === null ? event.ts : formatDateTime(parsedMs));
    time.dateTime = event.ts;
    if (parsedMs !== null) time.title = formatDateTimeTooltip(parsedMs);
    row.append(time, " ", element("span", description));
    rows.prepend(row);
    if (rows.childElementCount > 50) rows.lastElementChild?.remove();
    panel.hidden = false;
  };
}
