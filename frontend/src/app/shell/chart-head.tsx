// The head of a chart card: title, an optional control beside it, and the series legend.
import type { ReactElement } from "react";

import { cn } from "../cn";
import { DIALOG_ID } from "../net-downloads/dialog";
import { CHART_HEAD_TITLE, CPU_TOGGLE, H2, LEGEND, LEGEND_ITEM, LINE_KEY } from "../ui/dashboard";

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

/** A chart title that has more behind it: dotted underline, stronger while its group is hovered. */
export const NET_TITLE =
  "cursor-default underline decoration-[color-mix(in_srgb,var(--text-muted)_65%,transparent)] decoration-dotted decoration-1 underline-offset-4 [text-decoration-skip-ink:auto] [transition:text-decoration-color_120ms_ease] group-hover/title:decoration-ink-secondary";

function NetTitle({ title, net }: { readonly title: string; readonly net: NetHead }): ReactElement {
  const { handlers } = net;
  return (
    <div
      className="group/title inline-flex min-w-0 flex-wrap items-center gap-1.5"
      onPointerEnter={(event) => {
        handlers.onGroupEnter(event.currentTarget, event.pointerType);
      }}
      onPointerLeave={handlers.onGroupLeave}
    >
      <h2 className={`${H2} ${NET_TITLE}`}>{title}</h2>
      <button
        type="button"
        className={cn(
          "group/trigger inline-flex cursor-pointer items-center gap-1 rounded-full border border-line bg-page px-[7px] py-px font-[family-name:inherit] text-[11px] leading-[1.45] font-medium whitespace-nowrap text-ink-secondary tabular-nums",
          "[transition:border-color_120ms_ease,color_120ms_ease,background-color_120ms_ease]",
          "hover:border-axis hover:bg-surface hover:text-ink aria-expanded:border-axis aria-expanded:bg-surface aria-expanded:text-ink",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1",
        )}
        data-active={net.active ? "" : undefined}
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
        <span
          className={cn(
            "flex-none text-[11px] leading-none",
            net.active ? "text-ink" : "text-ink-secondary",
          )}
          aria-hidden="true"
        >
          ↓
        </span>
        <span>{net.label}</span>
        <svg
          className="flex-none opacity-75 transition-[rotate] duration-[140ms] ease-[ease] group-aria-expanded/trigger:rotate-180"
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
    <div className={CHART_HEAD_TITLE}>
      <h2 className={H2}>{props.title}</h2>
      <button
        type="button"
        className={CPU_TOGGLE}
        data-ui="cpu-timing-toggle"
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
  return <h2 className={H2}>{title}</h2>;
}

export function ChartHead(props: ChartHeadProps): ReactElement {
  const handlers = props.net?.handlers;
  return (
    <>
      <Title {...props} />
      <ul className={LEGEND} data-ui="legend">
        {props.legend.map((entry) => {
          const { hostId } = entry;
          const hover = handlers !== undefined && hostId !== undefined;
          return (
            <li
              key={`${hostId ?? ""}:${entry.label}`}
              className={cn(
                LEGEND_ITEM,
                "whitespace-nowrap",
                hover &&
                  "-mx-1 -my-px cursor-default rounded px-1 py-px [transition:background-color_120ms_ease] hover:bg-page hover:text-ink",
              )}
              data-net={hover ? "legend-host" : undefined}
              onPointerEnter={
                hover
                  ? (event): void => {
                      handlers.onLegendEnter(hostId, event.currentTarget, event.pointerType);
                    }
                  : undefined
              }
              onPointerLeave={hover ? handlers.onLegendLeave : undefined}
            >
              <span className={LINE_KEY} style={{ backgroundColor: `var(${entry.colorVar})` }} />
              <span>{entry.label}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
