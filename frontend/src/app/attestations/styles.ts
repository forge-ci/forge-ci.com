// Classes shared by the Attestations tab: its React views, the imperative shell in
// ../../attestation-stats.ts and the latency chart in ../../attestation-chart.ts.
// Tailwind scans this file.
import { CARD_BASE } from "../ui/dashboard";

export type StageKey = "lock" | "prepare" | "command" | "post" | "publish";

/** A stage's color, as a fill for SVG marks and as a background for HTML ones. */
export const STAGE_FILL: Readonly<Record<StageKey, string>> = {
  lock: "bg-stage-lock fill-stage-lock",
  prepare: "bg-stage-prepare fill-stage-prepare",
  command: "bg-stage-command fill-stage-command",
  post: "bg-stage-post fill-stage-post",
  publish: "bg-stage-publish fill-stage-publish",
};

/** The square color key of a stage. */
export const SWATCH = "inline-block size-[9px] flex-none rounded-[2px]";

/** A card of the tab. */
export const PANEL = `${CARD_BASE} min-w-0 overflow-hidden border-line px-4 py-3.5`;
export const PANEL_HEAD =
  "mb-2.5 flex flex-nowrap items-start justify-between gap-2.5 compact:flex-wrap";
export const PANEL_TITLE = "m-0 text-[14px] font-[650]";
export const PANEL_DESC = "mx-0 mt-0.5 mb-0 text-[12px] text-ink-secondary";

export const MONO = "font-code text-[11.5px]";
export const NUM = "whitespace-nowrap tabular-nums";
export const TEXT_WARN = "font-semibold text-warning-ink";

/** The second line of a table cell. */
export const CELL_SUB =
  "whitespace-nowrap text-ink-secondary compact:whitespace-normal compact:wrap-anywhere";
export const CELL_STACK = "flex min-w-0 flex-col gap-0.5";

/** A table cell. On a phone the row becomes a card and its cells lose their own box. */
export const TD =
  "border-b border-line px-1.5 py-[7px] text-left align-middle compact:min-w-0 compact:border-0 compact:p-0";
export const TH =
  "border-b border-axis px-1.5 py-[7px] text-left align-middle text-[11.5px] font-semibold whitespace-nowrap text-ink-secondary";

const CARD_LABEL =
  "compact:before:mb-px compact:before:block compact:before:font-semibold compact:before:tracking-[0.03em] compact:before:text-ink-muted compact:before:uppercase compact:before:content-[attr(data-label)]";
/** On a phone, a cell names itself from its `data-label`. */
export const TD_LABEL = `${CARD_LABEL} compact:before:text-[10px]`;
export const TD_LABEL_SMALL = `${CARD_LABEL} compact:before:text-[9.5px]`;

const BADGE_BOX =
  "inline-flex w-fit items-center gap-1 rounded-full border px-[7px] py-0.5 text-[11px] font-semibold whitespace-nowrap";
export const BADGE = {
  active: `${BADGE_BOX} border-[color-mix(in_srgb,var(--series-1)_50%,var(--border))] bg-[color-mix(in_srgb,var(--series-1)_12%,var(--page))] text-series-1`,
  pass: `${BADGE_BOX} border-[color-mix(in_srgb,var(--good-text)_45%,var(--border))] bg-page text-good-ink`,
  fail: `${BADGE_BOX} border-[color-mix(in_srgb,var(--danger)_55%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_10%,var(--page))] text-danger-ink`,
  warn: `${BADGE_BOX} border-[color-mix(in_srgb,var(--warning)_55%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_10%,var(--page))] text-warning-ink`,
  pending: `${BADGE_BOX} border-warning bg-page text-warning-ink`,
} as const;

const SMALL_BUTTON =
  "cursor-pointer rounded-[5px] border border-line bg-page px-1.5 py-[3px] font-[family-name:inherit] text-[11.5px] leading-[inherit] text-inherit";
/** Opens a row's inspector; `aria-expanded` marks it open. */
export const INSPECT_BUTTON = `${SMALL_BUTTON} min-w-[72px] text-center aria-expanded:border-series-1 aria-expanded:bg-[color-mix(in_srgb,var(--series-1)_14%,var(--page))] aria-expanded:font-semibold`;
/** A button of the output viewer; `aria-pressed` marks the chosen filter. */
export const MINI_BUTTON = `${SMALL_BUTTON} disabled:cursor-default disabled:opacity-45 aria-pressed:border-series-1 aria-pressed:bg-[color-mix(in_srgb,var(--series-1)_14%,var(--page))] aria-pressed:font-semibold`;

/** A row; on a phone it is a two-column card. */
export const ROW =
  "compact:grid compact:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] compact:gap-x-2.5 compact:gap-y-1.5 compact:rounded-lg compact:border compact:p-2.5";
export const ROW_TONE = {
  plain:
    "hover:bg-[color-mix(in_srgb,var(--series-1)_5%,transparent)] compact:border-line compact:bg-page compact:hover:bg-page",
  fail: "bg-[color-mix(in_srgb,var(--danger)_7%,transparent)] compact:border-[color-mix(in_srgb,var(--danger)_40%,var(--border))] compact:bg-[color-mix(in_srgb,var(--danger)_8%,var(--page))]",
  slow: "bg-[color-mix(in_srgb,var(--warning)_7%,transparent)] compact:border-[color-mix(in_srgb,var(--warning)_45%,var(--border))] compact:bg-[color-mix(in_srgb,var(--warning)_8%,var(--page))]",
} as const;
export const ROW_SELECTED = "[box-shadow:inset_3px_0_0_var(--series-1)]";
