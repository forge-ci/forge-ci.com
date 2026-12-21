// Class lists that several dashboard views share. Tailwind scans this file (see
// ../styles/tailwind.css), so plain modules such as main.ts and the chart classes import
// these constants instead of writing class names of their own.

/** A control keeps the page's font. A bare `font: inherit` would undo the size next to it. */
const CONTROL_FONT = "font-[family-name:inherit] leading-[inherit]";
const FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-series-1";

// ---- what the browser gave an element before the reset
// Tailwind's preflight makes controls, code and links inherit everything. These lists hand an
// element back the browser's own value where the dashboard was built on it.
/** A control with the browser's control font, size and line height. */
export const NATIVE_FONT = "[font:revert]";
/** The same for a control that sets its own size: family and line height only. */
export const NATIVE_FONT_FAMILY = "font-[family-name:revert] leading-[revert]";
/** `code` in the browser's monospace font. */
export const CODE = "font-[family-name:revert]";
/** A link in the browser's link colors, visited or not. */
export const LINK_COLOR = "text-[color:revert]";
export const PLACEHOLDER = "placeholder:text-[color:revert]";
/** A select the browser draws entirely by itself. */
export const NATIVE_SELECT = "[all:revert]";
/** A paragraph with the usual space above and below. */
export const PARAGRAPH = "my-[1em]";
/** The size and weight of an `h3`. Margins are the caller's. */
export const H3 = "text-[1.17em] font-bold";

// ---- headings
export const H1 = "m-0 text-[22px] font-semibold whitespace-nowrap";
/** The layout of every dashboard h2. Add a size, or use `H2`. */
export const H2_ROW = "m-0 flex items-center gap-2 font-semibold";
export const H2 = `${H2_ROW} text-[15px]`;

// ---- page chrome
export const PAGE_HEADER =
  "mb-5 flex items-center justify-between gap-4 compact:flex-col compact:items-start compact:gap-2.5";
export const SUBTITLE = "mx-0 mt-0.5 mb-0 text-ink-secondary";
export const ACTIONS = "flex flex-wrap items-center justify-end gap-x-3.5 gap-y-2";
export const ACTION_LINK = "text-inherit underline underline-offset-[0.2em]";
export const ACTION_BUTTON = `${ACTION_LINK} cursor-pointer border-0 bg-transparent p-0 [font:inherit]`;
export const UPDATE_BUTTON = `cursor-pointer rounded-full border border-[color-mix(in_srgb,var(--series-1)_60%,transparent)] bg-[color-mix(in_srgb,var(--series-1)_16%,var(--surface-1))] px-2.5 py-0.5 ${CONTROL_FONT} text-[length:inherit] font-semibold text-ink no-underline`;
/** Fixed width, so the ticking label never shifts the header. */
export const FRESHNESS = "inline-block min-w-[15em] text-right text-ink-secondary tabular-nums";
export const FOOTER = "mt-6 text-[12px] text-ink-muted";
export const FOOTER_LINK = "text-ink-secondary underline";
export const FATAL = `${PARAGRAPH} p-6 text-ink`;

// ---- tabs and view history
export const NAV = "mb-3.5 flex items-center gap-2.5 border-b border-line bg-page";
export const TAB_STRIP = "flex min-w-0 flex-auto gap-1 overflow-x-auto";
export const TAB = `cursor-pointer rounded-t-md border-0 border-b-2 border-transparent bg-transparent px-3 py-2.5 [font:inherit] whitespace-nowrap text-ink-secondary [transition:color_0.15s_ease,border-bottom-color_0.18s_ease,background-color_0.15s_ease] hover:bg-[color-mix(in_srgb,var(--text-primary)_4%,transparent)] hover:text-ink focus-visible:-outline-offset-3 ${FOCUS_RING} aria-selected:border-b-series-1 aria-selected:font-semibold aria-selected:text-ink motion-reduce:transition-none`;
/** Classes that play a panel's entrance, by the direction of the navigation. */
export const PANEL_ENTER = {
  forward: ["animate-panel-forward", "motion-reduce:animate-none"],
  back: ["animate-panel-back", "motion-reduce:animate-none"],
} as const;
export const HISTORY_NAV =
  "inline-flex flex-none items-center overflow-hidden rounded-lg border border-line bg-surface";
export const HISTORY_BUTTON = `inline-flex h-7 w-[30px] cursor-pointer items-center justify-center border-0 bg-transparent p-0 font-[family-name:inherit] text-[14px] leading-none text-ink [transition:background-color_0.14s_ease,color_0.14s_ease,transform_0.1s_ease] not-first:border-l not-first:border-line focus-visible:-outline-offset-2 ${FOCUS_RING} enabled:hover:bg-surface-hover enabled:active:[transform:scale(0.94)] disabled:cursor-default disabled:text-ink-muted disabled:opacity-[0.42] motion-reduce:transition-none`;

// ---- cards and charts
/** A card without padding or a border color. `CARD` is the usual one. */
export const CARD_BASE = "rounded-[10px] border bg-surface";
export const CARD = `${CARD_BASE} border-line p-4`;
export const CHART_CARD = `${CARD} min-w-0`;
export const CHART_GRID =
  "grid grid-cols-[repeat(auto-fit,minmax(min(100%,520px),1fr))] gap-4 compact:grid-cols-[minmax(0,1fr)]";
export const CHART_HEAD = "flex flex-wrap items-center justify-between gap-3";
export const CHART_HEAD_TITLE = "inline-flex flex-wrap items-center gap-2";
export const CHART_DESC = "mx-0 mt-0.5 mb-2 text-[12px] text-ink-secondary";
const LEGEND_BASE = "m-0 flex list-none flex-wrap p-0 text-[12px] text-ink-secondary";
export const LEGEND = `${LEGEND_BASE} gap-x-3.5 gap-y-1`;
export const LEGEND_ITEM = "inline-flex items-center gap-1.5";
/** The short colored line that names a series. The color is set inline. */
export const LINE_KEY = "inline-block h-0.5 w-3.5 flex-none rounded-[1px]";
export const PLOT = "relative w-full max-w-full min-w-0 overflow-hidden";

// ---- the CPU timing drawer
export const CPU_TOGGLE = `cursor-pointer rounded-full border border-line bg-page px-2 py-0.5 ${CONTROL_FONT} text-[11.5px] font-medium whitespace-nowrap text-ink-secondary [transition:border-color_0.14s_ease,color_0.14s_ease,background-color_0.14s_ease] hover:border-series-1 hover:bg-[color-mix(in_srgb,var(--series-1)_12%,var(--page))] hover:text-ink focus-visible:outline-offset-2 ${FOCUS_RING} aria-expanded:border-series-1 aria-expanded:bg-[color-mix(in_srgb,var(--series-1)_12%,var(--page))] aria-expanded:text-ink motion-reduce:transition-none`;
export const CPU_DRAWER = `${CARD_BASE} mt-4 border-[color-mix(in_srgb,var(--series-1)_42%,var(--border))] p-4`;
export const CPU_DRAWER_ENTER = ["animate-drawer-enter", "motion-reduce:animate-none"] as const;
export const CPU_DRAWER_HEAD = "mb-3 flex flex-wrap items-start justify-between gap-3";
export const CPU_CLOSE = `cursor-pointer rounded-md border border-line bg-page px-2.5 py-1 ${CONTROL_FONT} text-[12px] font-medium whitespace-nowrap text-ink [transition:border-color_0.14s_ease] hover:border-series-1 focus-visible:outline-offset-2 ${FOCUS_RING} motion-reduce:transition-none`;

// ---- the CPU and stall chart
export const STALL_CARD = `${CHART_CARD} col-span-full`;
export const STALL_LEGEND = `${LEGEND_BASE} justify-start gap-3.5`;
export const STALL_H3 = `mx-0 ${PARAGRAPH} ${H3}`;
export const STALL_PLOT = "w-full overflow-clip [contain:inline-size]";
export const STALL_DETAILS = `${PARAGRAPH} wrap-anywhere whitespace-pre-line text-ink-secondary tabular-nums`;
export const STALL_WARNING =
  "self-center rounded-full border border-warning-ink px-2 py-[3px] text-[0.8rem] text-warning-ink";

// ---- host cards
/** A card's first row: its title on the left and its status on the right. */
export const CARD_HEAD = "flex items-center justify-between gap-3";
const HARDWARE_BASE = "mx-0 mt-0 mb-3 text-[13px] tabular-nums";
/** The one-line machine summary. Hovering it shows the details. */
export const HARDWARE = `${HARDWARE_BASE} cursor-help`;
export const HARDWARE_MISSING = `${HARDWARE_BASE} cursor-default text-ink-secondary`;

// ---- status pills: icon and label, never color alone. The color sits on the icon.
/** A pill without a border color. `PILL` is the usual one. */
export const PILL_BASE =
  "inline-flex items-center gap-1.5 rounded-full border bg-surface px-2.5 py-[3px] text-[12px] whitespace-nowrap text-ink-secondary";
export const PILL = `${PILL_BASE} border-line`;
export const STATUS_ICON = {
  live: "text-good",
  stale: "text-warning",
  none: "text-ink-muted",
} as const;
export type StatusKind = keyof typeof STATUS_ICON;

// ---- tiles: a label, a large value and a detail line
export const TILE_GRID = "grid gap-x-4 gap-y-3";
export const TILES = `${TILE_GRID} grid-cols-3 compact:grid-cols-2`;
export const TILE_LABEL = "text-[12px] text-ink-secondary";
export const TILE_VALUE = "text-[22px] font-semibold";
export const TILE_DETAIL = "text-[12px] text-ink-secondary";
/** A note that fills the whole row of a grid. */
/** `EMPTY` without a color. */
export const EMPTY_BASE = "col-span-full m-0";
export const EMPTY = `${EMPTY_BASE} text-ink-secondary`;
export const EMPTY_FAILED = `${EMPTY_BASE} text-danger-ink`;
export const DANGER_TEXT = "text-danger-ink";
/** A small secondary line under a host's tiles. */
export const HOST_NOTE = "mx-0 mt-1.5 mb-0 cursor-help text-[12px] tabular-nums";

// ---- controls
export const CONTROLS = "mb-4 flex items-center gap-2.5";
export const CONTROLS_LABEL = "text-[12px] text-ink-secondary";
export const SEGMENTED = "inline-flex overflow-hidden rounded-lg border border-line bg-surface";
export const SEGMENTED_BUTTON = `cursor-pointer border-0 bg-transparent px-3 py-[5px] ${CONTROL_FONT} text-[13px] text-ink-secondary not-first:border-l not-first:border-line focus-visible:-outline-offset-2 ${FOCUS_RING} aria-pressed:bg-page aria-pressed:font-semibold aria-pressed:text-ink`;
export const SMALL_BUTTON = `cursor-pointer rounded border border-line bg-surface px-2 py-1 ${CONTROL_FONT} text-[12px] text-inherit`;

// ---- filter rows
/** A filter row without margins. `FILTERS` is the usual one. */
export const FILTERS_BASE = "flex flex-wrap items-center gap-x-2 gap-y-1.5";
export const FILTERS = `${FILTERS_BASE} mt-3.5 mb-2`;
export const FILTER_LABEL =
  "inline-flex items-center gap-[5px] rounded-[20px] border border-line bg-surface py-0 pr-1 pl-2.5 text-ink-secondary [transition:border-color_0.14s_ease,background-color_0.14s_ease,color_0.14s_ease] motion-reduce:transition-none data-[active=true]:border-series-1 data-[active=true]:bg-[color-mix(in_srgb,var(--series-1)_8%,var(--surface-1))] data-[active=true]:text-ink";
export const FILTER_INPUT = "min-w-[150px] flex-[1_1_170px]";
export const FILTER_BUTTON = "flex-none whitespace-nowrap";

// ---- KPI cards
export const STAT_CARDS = "grid grid-cols-[repeat(auto-fit,minmax(152px,1fr))] gap-2.5";
export const STAT = "flex flex-col gap-[5px]";
export const STAT_VALUE =
  "text-[length:clamp(20px,2vw,26px)] leading-[1.15] whitespace-nowrap tabular-nums";
export const STAT_NOTE = "text-ink-secondary";

// ---- tables that scroll sideways, with a shadow where content is cut off
/** A scroll box without its bottom margin. `SCROLL` is the usual one. */
export const SCROLL_BASE = "scroll-shadow-x overflow-x-auto";
export const SCROLL = `${SCROLL_BASE} mb-2.5`;

// ---- timing cells and small progress bars
/** A timing cell without its column gap. `TIMING` is the usual one. */
export const TIMING_BASE =
  "inline-flex flex-nowrap items-center gap-y-[5px] whitespace-nowrap tabular-nums";
export const TIMING = `${TIMING_BASE} gap-x-2`;
export const BAR = "relative inline-flex items-center";
/** The fill color of a bar, by what the bar says. */
export const BAR_FILL = {
  runtime: "[--fill:var(--series-2)]",
  slots: "[--fill:var(--series-1)]",
  warning: "[--fill:var(--warning)]",
  stale: "[--fill:var(--text-muted)]",
} as const;
/** A progress element without a size. `PROGRESS` is the usual size. */
export const PROGRESS_BASE =
  "appearance-none rounded-[10px] border-0 bg-grid align-[-0.2em] [&::-moz-progress-bar]:rounded-[inherit] [&::-moz-progress-bar]:bg-(--fill) [&::-webkit-progress-bar]:rounded-[inherit] [&::-webkit-progress-bar]:bg-grid [&::-webkit-progress-value]:rounded-[inherit] [&::-webkit-progress-value]:bg-(--fill)";
export const PROGRESS = `${PROGRESS_BASE} h-[7px] w-[78px]`;
