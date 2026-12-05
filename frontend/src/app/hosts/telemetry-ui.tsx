// Shared pieces of the telemetry sections on a host card: the section frame, its head,
// the label and value grid, and alerts.
import type { ReactElement, ReactNode } from "react";

import { cn } from "../cn";

/** A telemetry section, set off from what is above it by a rule. */
export const SECTION = "mt-3.5 border-t border-line pt-3";
export const HEAD = "flex flex-wrap items-center justify-between gap-2";
export const TITLE_GROUP = "inline-flex min-w-0 flex-wrap items-baseline gap-2";
export const TITLE = "m-0 text-[13px] font-semibold text-ink";
/** How long ago the host reported the section. */
export const AGE = "text-[11.5px] text-ink-muted tabular-nums";
export const BADGES = "inline-flex items-center gap-1.5";

/** A grid of labelled numbers. */
export const KV =
  "mx-0 mt-2 mb-0 grid grid-cols-[repeat(auto-fit,minmax(92px,1fr))] gap-x-3 gap-y-2";
export const KV_VALUE = "mx-0 mt-0.5 mb-0 text-[14px] font-semibold text-ink tabular-nums";
export const KV_SUB = "mt-px text-[11px] wrap-anywhere text-ink-muted tabular-nums";

export const NOTE = "mx-0 mt-1.5 mb-0 text-[12px] wrap-anywhere text-ink-secondary";

const TAG =
  "inline-flex items-center rounded-full border bg-page px-[7px] py-0.5 text-[11px] whitespace-nowrap";

/** A small label for a mode or a flag. */
export function Tag(props: {
  readonly warn?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <span
      className={cn(
        TAG,
        props.warn === true ? "border-warning text-ink" : "border-line text-ink-secondary",
      )}
    >
      {props.children}
    </span>
  );
}

const ALERT = "m-0 rounded-md border bg-page px-2 py-[5px] text-[12px] wrap-anywhere";
const ALERT_TONES = {
  warn: "border-warning text-ink",
  error: "border-series-3 text-danger-ink",
} as const;

/** Classes of a warning or an error line. */
export function alertClass(tone: keyof typeof ALERT_TONES, extra?: string): string {
  return cn(ALERT, ALERT_TONES[tone], extra);
}
