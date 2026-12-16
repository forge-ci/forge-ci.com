import {
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
} from "react";

import type { HostSlots, LaneSlots, SlotBreakdown, StaticSlots } from "../../api";
import { binaryBytes, pct } from "../../format";
import { cn } from "../cn";
import { PILL_BASE } from "../ui/dashboard";
import {
  formatStaticActivity,
  hostStaticSlots,
  StaticBadge,
  StaticStatusPill,
  staticLaneTooltip,
} from "../ui/static-lane";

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
const POPUP_ESTIMATED_HEIGHT_PX = 280;

function count(value: number | null): string {
  return String(value ?? "—");
}

function laneColor(lane: string): string {
  return LANE_COLORS.get(lane) ?? "var(--text-muted)";
}

function reasonLabel(reason: string): string {
  return REASON_LABELS.get(reason) ?? reason;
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
        {fleet.map((lane) => {
          const isStatic = lane.static === true;
          const tooltip = isStatic ? staticLaneTooltip(lane) : undefined;
          return (
            <li
              key={lane.lane}
              title={tooltip}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-line bg-page px-2 py-1 text-ink-secondary tabular-nums"
            >
              <LaneName lane={lane.lane} />
              {isStatic && <StaticBadge />}
              {isStatic && (
                <StaticStatusPill status={lane.static_status ?? "standing"} title={tooltip} />
              )}
              <span>{count(lane.busy)} busy</span>
              <span>{count(lane.queued)} queued</span>
            </li>
          );
        })}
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
          {reasonLabel(lane.blocked_reason)}
        </span>
      )}
    </li>
  );
}

interface LanePreview {
  readonly text: string;
  readonly blocker: string | null;
  readonly segments: readonly { readonly lane: string; readonly count: number }[];
  readonly freeSpacer: number;
}

function activeStaticLanes(slots: HostSlots): { readonly lane: string; readonly busy: number }[] {
  return hostStaticSlots(slots).flatMap((fixed) =>
    fixed.busy !== null && fixed.busy > 0 ? [{ lane: fixed.lane, busy: fixed.busy }] : [],
  );
}

function previewBlocker(lanes: readonly LaneSlots[]): string | null {
  const reasons = [
    ...new Set(
      lanes.flatMap((lane) =>
        lane.blocked_reason === null ? [] : [reasonLabel(lane.blocked_reason)],
      ),
    ),
  ];
  if (reasons.length === 0) return null;
  return reasons.length === 1 ? (reasons[0] ?? null) : `${String(reasons.length)} holds`;
}

function lanePreviewSummary(slots: HostSlots): LanePreview {
  const staticLanes = hostStaticSlots(slots);
  const totalLanes = slots.lanes.length + staticLanes.length;
  const dynamicBusy = slots.lanes
    .filter((lane) => lane.busy > 0)
    .map((lane) => ({ lane: lane.lane, busy: lane.busy }));
  const staticBusy = activeStaticLanes(slots);
  const active = [...dynamicBusy, ...staticBusy].sort((a, b) => b.busy - a.busy);
  const totalQueued = slots.lanes.reduce((sum, lane) => sum + lane.queued, 0);
  const prefix = `${String(totalLanes)} ${totalLanes === 1 ? "lane" : "lanes"}`;
  const detail =
    active.length > 0
      ? active.map((item) => `${item.lane} ${String(item.busy)}`).join(", ")
      : totalQueued > 0
        ? `${String(totalQueued)} queued`
        : "all idle";
  const segments = (dynamicBusy.length > 0 ? dynamicBusy : staticBusy).map((item) => ({
    lane: item.lane,
    count: item.busy,
  }));
  const freeSpacer =
    dynamicBusy.length > 0 && slots.free !== null && slots.free > 0 ? slots.free : 0;
  return {
    text: `${prefix} · ${detail}`,
    blocker: previewBlocker(slots.lanes),
    segments,
    freeSpacer,
  };
}

function StaticLaneSummaryRow({ fixed }: { readonly fixed: StaticSlots }): ReactElement {
  const status = fixed.status ?? "standing";
  const tooltip = staticLaneTooltip(fixed);
  return (
    <div className="grid gap-1 border-t border-line py-1.5" data-static-lane={fixed.lane}>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          <LaneName lane={fixed.lane} />
          <StaticBadge />
          <StaticStatusPill status={status} title={tooltip} />
        </span>
        <span className="text-ink-secondary">{formatStaticActivity(fixed)}</span>
      </div>
      {tooltip !== undefined && (
        <div className="text-[11px] text-ink-secondary" data-static-reason={fixed.lane}>
          {tooltip}
        </div>
      )}
    </div>
  );
}

function LaneSummaryPopup(props: {
  readonly id: string;
  readonly slots: HostSlots;
  readonly placeAbove: boolean;
}): ReactElement {
  const { id, slots, placeAbove } = props;
  const staticLanes = hostStaticSlots(slots);
  return (
    <div
      id={id}
      role="status"
      data-slot-summary={slots.host}
      className={cn(
        "pointer-events-none absolute inset-x-0 z-30 rounded-[10px] border border-line bg-surface px-3 py-2.5 text-xs text-ink [box-shadow:var(--shadow-hover-card)] dark:border-line-popover dark:bg-surface-elevated",
        placeAbove ? "bottom-full mb-1.5" : "top-full mt-1.5",
      )}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold tracking-[0.04em] text-ink-secondary uppercase">
          {slots.host} · Lane breakdown
        </span>
        <span className="text-[11px] text-ink-secondary">
          {slots.busy} / {count(slots.dynamic_cap)} dynamic
        </span>
      </div>
      {slots.lanes.length > 0 && (
        <ul aria-label="Lane slots. Lanes share the host’s dynamic cap.">
          {slots.lanes.map((lane) => (
            <LaneRow key={lane.lane} lane={lane} />
          ))}
        </ul>
      )}
      {staticLanes.map((fixed) => (
        <StaticLaneSummaryRow key={fixed.lane} fixed={fixed} />
      ))}
      <div
        className="mt-1.5 flex items-center justify-between gap-2 border-t border-line pt-1.5 text-[11px] font-medium text-active-ink"
        data-slot-summary-foot=""
      >
        <span>Click to open GitOps</span>
        <span aria-hidden="true">→</span>
      </div>
    </div>
  );
}

function isPrimaryUnmodifiedClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function LanePreviewContent({ preview }: { readonly preview: LanePreview }): ReactElement {
  return (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <span
          className="flex h-2 w-10 flex-none gap-px overflow-hidden rounded bg-grid"
          aria-hidden="true"
        >
          {preview.segments.map((segment) => (
            <span
              key={segment.lane}
              style={{ flex: segment.count, background: laneColor(segment.lane) }}
            />
          ))}
          {preview.freeSpacer > 0 && <span style={{ flex: preview.freeSpacer }} />}
        </span>
        <span className="min-w-0 truncate text-ink">{preview.text}</span>
      </span>
      {preview.blocker !== null && (
        <span className="max-w-[9rem] flex-none truncate rounded-full border border-warning/40 bg-warning-wash px-1.5 py-px text-[11px] font-medium text-warning-ink">
          {preview.blocker}
        </span>
      )}
      <span className="flex-none font-medium whitespace-nowrap text-active-ink group-hover/lanes:underline">
        GitOps →
      </span>
    </>
  );
}

function HostLanePreview(props: {
  readonly slots: HostSlots;
  readonly onOpenGitOps?: (() => void) | undefined;
}): ReactElement {
  const { slots, onOpenGitOps } = props;
  const [open, setOpen] = useState(false);
  const [placeAbove, setPlaceAbove] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lastPointerType = useRef<string>("mouse");
  const summaryId = useId();
  const preview = lanePreviewSummary(slots);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return (): void => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const showSummary = (): void => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (rect !== undefined) {
      setPlaceAbove(
        window.innerHeight - rect.bottom < POPUP_ESTIMATED_HEIGHT_PX &&
          rect.top > POPUP_ESTIMATED_HEIGHT_PX,
      );
    }
    setOpen(true);
  };

  const closeSummary = (): void => {
    setOpen(false);
  };

  const handlePointerEnter = (event: PointerEvent<HTMLAnchorElement>): void => {
    lastPointerType.current = event.pointerType;
    if (event.pointerType !== "touch") showSummary();
  };

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    setOpen(false);
    if (onOpenGitOps !== undefined && isPrimaryUnmodifiedClick(event)) {
      event.preventDefault();
      onOpenGitOps();
    }
  };

  return (
    <div ref={wrapRef} className="relative mt-1.5" data-slot-preview-wrap={slots.host}>
      <a
        href="#gitops"
        data-slot-preview={slots.host}
        aria-describedby={open ? summaryId : undefined}
        className="group/lanes flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-line bg-page px-2 py-1.5 text-xs text-ink-secondary no-underline [transition:border-color_120ms_ease,background-color_120ms_ease,color_120ms_ease] hover:border-series-1 hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1 motion-reduce:transition-none"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={closeSummary}
        onMouseEnter={() => {
          if (lastPointerType.current !== "touch") showSummary();
        }}
        onMouseLeave={closeSummary}
        onFocus={showSummary}
        onBlur={closeSummary}
        onClick={handleClick}
      >
        <LanePreviewContent preview={preview} />
        <span className="sr-only">{` (${slots.host})`}</span>
      </a>
      {open && <LaneSummaryPopup id={summaryId} slots={slots} placeAbove={placeAbove} />}
    </div>
  );
}

export function HostLaneSlots({
  slots,
  onOpenGitOps,
}: {
  readonly slots: HostSlots;
  readonly onOpenGitOps?: (() => void) | undefined;
}): ReactElement {
  const hasLanes = slots.lanes.length > 0 || hostStaticSlots(slots).length > 0;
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
      {hasLanes && <HostLanePreview slots={slots} onOpenGitOps={onOpenGitOps} />}
    </div>
  );
}
