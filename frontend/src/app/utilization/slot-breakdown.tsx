import type { ReactElement } from "react";

import type { HostSlots, LaneSlots, SlotBreakdown } from "../../api";
import { binaryBytes, pct } from "../../format";
import { PILL_BASE } from "../ui/dashboard";

const LANE_COLORS = new Map([
  ["fastled", "var(--series-2)"],
  ["forge-ci", "var(--series-1)"],
  ["obs-rust", "var(--stage-prepare)"],
  ["talos-hq", "var(--series-3)"],
  ["twp", "var(--stage-publish)"],
]);

const REASON_LABELS = new Map([
  ["host-memory-budget", "Memory budget"],
  ["live-memory-headroom", "Memory headroom"],
  ["memory-psi", "Memory pressure"],
  ["drain", "Draining"],
]);

const BAR = "flex h-2 gap-px overflow-hidden rounded bg-page";

function count(value: number | null): string {
  return String(value ?? "—");
}

function laneColor(lane: string): string {
  return LANE_COLORS.get(lane) ?? "var(--text-muted)";
}

function LaneName({ lane }: { readonly lane: string }): ReactElement {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold break-all text-ink">
      <span
        className="size-2 flex-none rounded-full"
        aria-hidden="true"
        style={{ backgroundColor: laneColor(lane) }}
      />
      {lane}
    </span>
  );
}

export function FleetSlots({ fleet }: { readonly fleet: SlotBreakdown["fleet"] }): ReactElement {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <h3 className="font-semibold text-ink">Fleet by lane</h3>
      <ul className="flex flex-wrap gap-1.5">
        {fleet.map((lane) => (
          <li
            key={lane.lane}
            className="flex flex-wrap items-center gap-x-2 rounded-md border border-line bg-page px-2 py-1 text-ink-secondary tabular-nums"
          >
            <LaneName lane={lane.lane} />
            <span>{count(lane.busy)} busy</span>
            <span>{count(lane.queued)} queued</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function LaneRow({ lane }: { readonly lane: LaneSlots }): ReactElement {
  const color = laneColor(lane.lane);
  const states = [
    { name: "Busy", count: lane.busy, fill: color },
    {
      name: "Starting",
      count: lane.starting,
      fill: `color-mix(in srgb, ${color} 65%, var(--page))`,
    },
    { name: "Idle", count: lane.idle, fill: `color-mix(in srgb, ${color} 36%, var(--page))` },
    {
      name: "Free",
      count: lane.free - lane.blocked,
      fill: `color-mix(in srgb, ${color} 17%, var(--page))`,
    },
    {
      name: "Blocked",
      count: lane.blocked,
      fill: `repeating-linear-gradient(135deg, ${color} 0 2px, transparent 2px 4px)`,
    },
  ];
  return (
    <li className="grid gap-1 border-t border-line py-1.5" data-slot-lane={lane.lane}>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <LaneName lane={lane.lane} />
        <span className="text-ink-secondary">
          {lane.queued} queued · {lane.room} room
        </span>
      </div>
      <div className={BAR} aria-hidden="true">
        {states
          .filter((state) => state.count > 0)
          .map((state) => (
            <span key={state.name} style={{ flex: state.count, background: state.fill }} />
          ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-secondary">
        {states.map((state) => (
          <span key={state.name} className="whitespace-nowrap">
            <strong className="font-semibold text-ink">{state.count}</strong>{" "}
            {state.name.toLowerCase()}
          </span>
        ))}
      </div>
      {lane.blocked_reason !== null && (
        <span
          className={`${PILL_BASE} justify-self-start border-warning/40 bg-warning-wash whitespace-normal text-warning-ink`}
          title={lane.blocked_reason}
        >
          {REASON_LABELS.get(lane.blocked_reason) ?? lane.blocked_reason}
        </span>
      )}
    </li>
  );
}

export function HostLaneSlots({ slots }: { readonly slots: HostSlots }): ReactElement {
  const fixed = slots.static;
  const context = [
    slots.mem_available_bytes === null
      ? null
      : `MemAvailable ${binaryBytes(slots.mem_available_bytes)}`,
    slots.memory_psi_pct === null ? null : `Memory PSI ${pct(slots.memory_psi_pct)}`,
    slots.io_psi_pct === null ? null : `I/O PSI ${pct(slots.io_psi_pct)}`,
  ].filter((value) => value !== null);
  return (
    <div className="mt-2 text-xs tabular-nums">
      <p className="mb-1 font-medium text-ink">
        {slots.busy} busy · {slots.starting} starting · {slots.idle} idle · {count(slots.free)} free
      </p>
      {context.length > 0 && (
        <p className="mb-1 text-ink-secondary" title="PSI some, 10-second average">
          {context.join(" · ")}
        </p>
      )}
      <ul aria-label="Lane slots. Lanes share the host’s dynamic cap.">
        {slots.lanes.map((lane) => (
          <LaneRow key={lane.lane} lane={lane} />
        ))}
      </ul>
      {fixed !== null && fixed.cap !== 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-line py-1.5">
          <LaneName lane={fixed.lane} />
          <span className="text-ink-secondary">
            {fixed.busy === null
              ? `${String(fixed.cap)} static · activity unavailable`
              : fixed.cap === null
                ? `${String(fixed.busy)} busy`
                : `${String(fixed.busy)} busy / ${String(fixed.cap)} static`}
            {fixed.idle !== null && fixed.idle !== undefined && ` · ${String(fixed.idle)} idle`}
          </span>
        </div>
      )}
    </div>
  );
}
