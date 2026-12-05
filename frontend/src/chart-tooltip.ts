// Classes of a chart's crosshair tooltip and of the sections a chart adds under its readout.
// Charts are drawn imperatively, so their classes are plain strings; Tailwind scans this file.

const BOX =
  "pointer-events-none absolute z-2 border border-line bg-surface [box-shadow:var(--shadow-tooltip)]";
/** The tooltip of a chart that shows only its own series. */
export const TOOLTIP = `${BOX} top-2 min-w-[140px] rounded-lg px-2.5 py-2 text-[12px]`;
/** The denser tooltip of a chart that adds sections. */
export const TOOLTIP_WIDE = `${BOX} top-1 max-w-[280px] min-w-[210px] rounded-[7px] px-[9px] py-1.5 text-[11.5px] leading-[1.3]`;

export const TOOLTIP_TIME = "mb-1 text-ink-muted tabular-nums";
export const TOOLTIP_TIME_WIDE = "mb-0.5 text-[11px] text-ink-muted tabular-nums";
/** One series: color key, value, name. */
export const TOOLTIP_SERIES = "flex items-center gap-2";
export const TOOLTIP_SERIES_WIDE = "flex items-center gap-1.5";
export const TOOLTIP_VALUE = "text-ink tabular-nums";
export const TOOLTIP_LABEL = "text-ink-secondary";

/** A section under the readout, such as the top downloads at that moment. */
export const TOOLTIP_SECTION = "mt-[5px] flex flex-col gap-0.5 border-t border-line pt-1";
export const TOOLTIP_SECTION_HEAD =
  "mb-px text-[10px] font-semibold tracking-[0.04em] text-ink-secondary uppercase";
export const TOOLTIP_ROW = "flex min-w-0 items-center justify-between gap-3";
export const TOOLTIP_ROW_LEFT = "inline-flex min-w-0 flex-auto items-center gap-[5px]";
export const TOOLTIP_ROW_NAME = "max-w-[148px] min-w-0 truncate text-ink-secondary";
/** A dot in a host's series color; the caller sets the color. */
export const HOST_DOT = "inline-block size-1.5 flex-none rounded-full";
