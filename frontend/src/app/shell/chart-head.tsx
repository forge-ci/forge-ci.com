// The head of a chart card: title, an optional control beside it, and the series legend.
import type { ReactElement } from "react";

import { cn } from "../cn";
import { DIALOG_ID } from "../net-downloads/dialog";

export interface LegendEntry {
  readonly label: string;
  /** CSS custom property that holds the series color. */
  readonly colorVar: string;
  /** The host the series belongs to, when there is one. */
  readonly hostId: string | undefined;
}

/** The "Timing details" toggle on the CPU charts. */
export interface CpuTimingToggle {
  readonly open: boolean;
  /** `id` of the drawer the toggle controls. */
  readonly drawerId: string;
  readonly onToggle: () => void;
}

/** Pointer and focus events of the Network throughput head; anchors position the hover card. */
export interface NetHeadHandlers {
  readonly onGroupEnter: (anchor: HTMLElement, pointerType: string) => void;
  readonly onGroupLeave: () => void;
  readonly onTriggerClick: () => void;
  readonly onTriggerFocus: (trigger: HTMLElement) => void;
  readonly onTriggerBlur: () => void;
  readonly onLegendEnter: (hostId: string, anchor: HTMLElement, pointerType: string) => void;
  readonly onLegendLeave: () => void;
}

/** The "Top 3" downloads trigger on the Network throughput chart. */
export interface NetHead {
  /** Visible text, such as "Top 3 (6)". */
  readonly label: string;
  /** Downloads are running now. */
  readonly active: boolean;
  /** The downloads dialog is open. */
  readonly expanded: boolean;
  readonly handlers: NetHeadHandlers;
}

export interface ChartHeadProps {
  readonly title: string;
  readonly legend: readonly LegendEntry[];
  readonly cpuTiming?: CpuTimingToggle | undefined;
  readonly net?: NetHead | undefined;
}

function NetTitle({ title, net }: { readonly title: string; readonly net: NetHead }): ReactElement {
  const { handlers } = net;
  return (
    <div
      className="net-heading-group"
      onPointerEnter={(event) => {
        handlers.onGroupEnter(event.currentTarget, event.pointerType);
      }}
      onPointerLeave={handlers.onGroupLeave}
    >
      <h2 className="net-chart-title">{title}</h2>
      <button
        type="button"
        className={cn("net-fetch-trigger", net.active && "net-trigger-active")}
        popoverTarget={DIALOG_ID}
        aria-haspopup="dialog"
        aria-expanded={net.expanded}
        aria-controls={DIALOG_ID}
        aria-label={`${net.label} network downloads`}
        onClick={handlers.onTriggerClick}
        onFocus={(event) => {
          handlers.onTriggerFocus(event.currentTarget);
        }}
        onBlur={handlers.onTriggerBlur}
      >
        <span className="net-trigger-arrow" aria-hidden="true">
          ↓
        </span>
        <span>{net.label}</span>
        <svg
          className="net-trigger-chevron"
          viewBox="0 0 12 12"
          width="11"
          height="11"
          aria-hidden="true"
        >
          <path
            d="M3 4.5 6 7.5 9 4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </div>
  );
}

function CpuTitle(props: {
  readonly title: string;
  readonly toggle: CpuTimingToggle;
}): ReactElement {
  const { toggle } = props;
  return (
    <div className="chart-head-title">
      <h2>{props.title}</h2>
      <button
        type="button"
        className="cpu-timing-toggle"
        aria-expanded={toggle.open}
        aria-controls={toggle.drawerId}
        title="Show or hide per-core peak, system/other, on-CPU, I/O wait, and steal charts"
        onClick={toggle.onToggle}
      >
        {toggle.open ? "Hide timing ▴" : "Timing details ▾"}
      </button>
    </div>
  );
}

function Title({ title, cpuTiming, net }: ChartHeadProps): ReactElement {
  if (net !== undefined) return <NetTitle title={title} net={net} />;
  if (cpuTiming !== undefined) return <CpuTitle title={title} toggle={cpuTiming} />;
  return <h2>{title}</h2>;
}

export function ChartHead(props: ChartHeadProps): ReactElement {
  const handlers = props.net?.handlers;
  return (
    <>
      <Title {...props} />
      <ul className="legend">
        {props.legend.map((entry) => {
          const { hostId } = entry;
          const hover = handlers !== undefined && hostId !== undefined;
          return (
            <li
              key={`${hostId ?? ""}:${entry.label}`}
              className={hover ? "net-legend-host" : undefined}
              onPointerEnter={
                hover
                  ? (event): void => {
                      handlers.onLegendEnter(hostId, event.currentTarget, event.pointerType);
                    }
                  : undefined
              }
              onPointerLeave={hover ? handlers.onLegendLeave : undefined}
            >
              <span className="line-key" style={{ backgroundColor: `var(${entry.colorVar})` }} />
              <span>{entry.label}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
