// Classes of Git Ops. The React views and the imperative controller (git-ops.ts,
// git-ops-job-motion.ts) read them from here; Tailwind scans this file.
//
// A state picks its own entry (`laneFresh` or `laneStale`) in code. Tests find
// elements by `data-ops`, `data-ops-action` and `data-job-result`, never by class.
import {
  CODE,
  H2_ROW,
  H3,
  LINK_COLOR,
  NATIVE_FONT,
  NATIVE_FONT_FAMILY,
  PARAGRAPH,
  PLACEHOLDER,
  PROGRESS_BASE,
} from "../ui/dashboard";

export const styles = {
  // The section and its headings
  section: "mb-7",
  heading: `${H2_ROW} text-[length:clamp(20px,2.2vw,24px)]`,
  h3: `mx-0 mt-6 mb-2 ${H3}`,
  h3Inline: `m-0 ${H3}`,
  paragraph: PARAGRAPH,
  status: "text-ink-secondary",
  statusLine: `${PARAGRAPH} text-ink-secondary`,
  // Every input, select and plain button in Git Ops. They keep the browser's control font.
  control: `rounded-md border border-line bg-surface px-[9px] py-[5px] text-inherit ${NATIVE_FONT} ${PLACEHOLDER}`,
  filterSelect: `max-w-[min(200px,58vw)] rounded-md border-0 bg-transparent px-[3px] py-[5px] text-ink ${NATIVE_FONT}`,
  // A sub-tab; the dashboard tab strip's own look does not apply here
  nav: "mb-3.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line bg-page",
  navTab:
    "cursor-pointer rounded-none border-0 bg-transparent px-[9px] py-[5px] [font:inherit] whitespace-nowrap text-inherit [transition:color_0.15s_ease,border-bottom-color_0.18s_ease,background-color_0.15s_ease] focus-visible:outline-2 focus-visible:-outline-offset-3 focus-visible:outline-series-1 aria-selected:border-b-2 aria-selected:border-b-series-1 aria-selected:font-semibold motion-reduce:transition-none",
  // Plain tables: Fleet policy and Audit
  table: "w-full min-w-[620px] border-collapse",
  row: "hover:bg-[color-mix(in_srgb,var(--text-primary)_3.5%,transparent)]",
  cell: "border-b border-line text-left align-top px-2.5 py-2",
  // Banners
  staleBanner:
    "mx-0 mt-1.5 mb-3 flex flex-col gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--warning)_55%,transparent)] bg-[color-mix(in_srgb,var(--warning)_12%,var(--surface-1))] px-3 py-[9px] text-[0.85rem] text-ink",
  staleBannerHead: "flex items-baseline gap-2",
  staleBannerIcon: "shrink-0 text-[0.82rem] text-warning",
  staleBannerDetails: "ml-[18px]",
  staleBannerToggle:
    "cursor-pointer text-[0.78rem] font-semibold text-ink-secondary select-none hover:text-ink",
  staleRepoList: "mt-1.5 flex flex-wrap gap-[5px]",
  staleRepoChip: `cursor-pointer rounded-[5px] border border-[color-mix(in_srgb,var(--warning)_45%,var(--border))] bg-surface px-[7px] py-0.5 text-[0.75rem] text-ink ${NATIVE_FONT_FAMILY} [transition:border-color_0.12s_ease,background-color_0.12s_ease] hover:border-series-1 hover:bg-[color-mix(in_srgb,var(--series-1)_10%,var(--surface-1))]`,
  alert:
    "mx-0 mt-2 mb-3 flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-[color-mix(in_srgb,var(--series-3)_50%,transparent)] bg-[color-mix(in_srgb,var(--series-3)_12%,transparent)] px-3 py-2 text-[0.88rem] text-ink",
  hold: "pointer-events-none fixed right-5 bottom-5 z-40 m-0 rounded-full border border-[color-mix(in_srgb,var(--series-1)_50%,transparent)] bg-surface px-3 py-[7px] text-[0.82rem] text-ink [box-shadow:0_4px_14px_color-mix(in_srgb,var(--text-primary)_16%,transparent)]",
  // The GitHub sync pill
  syncPill: "items-center gap-1.5 text-[0.8rem] whitespace-nowrap tabular-nums",
  syncDot: "text-[0.65rem] leading-none",
  // KPI cards. They are buttons, so they keep the browser's control font.
  statCard: `group/stat relative cursor-pointer rounded-md border bg-surface px-3 py-2.5 text-left text-inherit [transition:transform_0.14s_cubic-bezier(0.22,1,0.36,1),border-color_0.14s_ease,background-color_0.14s_ease,box-shadow_0.16s_ease] hover:border-series-1 hover:bg-[color-mix(in_srgb,var(--series-1)_6%,var(--surface-1))] hover:[box-shadow:0_3px_10px_color-mix(in_srgb,var(--series-1)_14%,transparent)] hover:[transform:translateY(-1px)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1 active:[transform:translateY(0)] aria-pressed:border-series-1 aria-pressed:bg-[color-mix(in_srgb,var(--series-1)_10%,var(--surface-1))] aria-pressed:[box-shadow:0_0_0_1px_color-mix(in_srgb,var(--series-1)_45%,transparent)] motion-reduce:transition-none motion-reduce:hover:[transform:none] ${NATIVE_FONT}`,
  statCardPlain: "border-line",
  statCardWarn: "border-[color-mix(in_srgb,var(--warning)_55%,var(--border))]",
  statCardDanger: "border-[color-mix(in_srgb,var(--danger)_55%,var(--border))]",
  statHead: "flex w-full items-center justify-between gap-1.5 text-[0.82rem] text-ink-secondary",
  statCue:
    "text-[0.7rem] whitespace-nowrap text-ink-secondary opacity-100 [transition:color_0.14s_ease] group-hover/stat:text-series-1 group-aria-pressed/stat:text-series-1 motion-reduce:transition-none",
  statCaption: "truncate text-[0.76rem] leading-[1.3]",
  statRows: "mx-0 my-0.5 flex w-full flex-col gap-[3px]",
  statRow: "flex items-baseline justify-between gap-2 leading-[1.25]",
  statRowLabel: "text-[0.75rem] whitespace-nowrap text-ink-secondary",
  statRowValue: "text-[0.95rem] leading-[1.15] font-bold whitespace-nowrap text-ink tabular-nums",
  // The activity view: `data-loading` dims it, `data-entering` fades it in
  activity:
    "data-entering:animate-activity-enter data-loading:opacity-[0.68] data-loading:[transition:opacity_0.12s_ease] motion-reduce:animate-none motion-reduce:transition-none",
  // Fleet policy form
  actionForm: "mx-0 my-2.5 flex flex-wrap items-end gap-x-3 gap-y-2.5",
  actionField: "flex-col gap-1 text-[0.82rem] text-ink-secondary",
  reasonInput: `rounded-md border border-line bg-surface px-[9px] py-[5px] text-inherit min-w-[min(280px,75vw)] ${NATIVE_FONT} ${PLACEHOLDER}`,
  confirmBar:
    "mx-0 my-2 flex-wrap items-center gap-x-2.5 gap-y-2 rounded-lg border border-[color-mix(in_srgb,var(--warning)_55%,transparent)] bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] px-3 py-2 text-[0.85rem] text-ink",
  confirmActions: "ml-auto inline-flex items-center gap-2",
  confirmDanger:
    "rounded-md border border-[color-mix(in_srgb,var(--series-3)_65%,transparent)] bg-[color-mix(in_srgb,var(--series-3)_18%,var(--surface-1))] px-[9px] py-[5px] font-[family-name:revert] text-[length:revert] leading-[revert] font-semibold text-ink",
  fleetLanes: "flex flex-wrap gap-1.5",
  // Audit
  auditFooter: "mt-2 flex flex-wrap items-center gap-2.5",
  coveragePill:
    "inline-flex items-center rounded-full px-2 py-px text-[0.75rem] font-semibold whitespace-nowrap text-ink",
  coverageCurrent: "bg-[color-mix(in_srgb,var(--series-2)_18%,transparent)]",
  coveragePartial: "bg-[color-mix(in_srgb,var(--warning)_22%,transparent)]",
  coverageStale: "bg-[color-mix(in_srgb,var(--series-3)_18%,transparent)]",
  // Toolbar and runtime legend
  toolbar: "mx-0 mt-5 mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2",
  toolbarLeft: "inline-flex flex-wrap items-center gap-x-3 gap-y-2",
  segmented: "inline-flex overflow-hidden rounded-md border border-line bg-surface",
  segmentedButton: `cursor-pointer rounded-none border-0 bg-transparent px-2.5 py-1 text-[0.8rem] text-ink-secondary ${NATIVE_FONT_FAMILY} aria-pressed:bg-[color-mix(in_srgb,var(--series-1)_16%,transparent)] aria-pressed:font-semibold aria-pressed:text-ink`,
  bulkToggle: `cursor-pointer rounded-md border border-line bg-surface px-2.5 py-1 text-[0.8rem] text-ink-secondary ${NATIVE_FONT_FAMILY}`,
  runtimeLegend: "items-center gap-2.5 text-[0.78rem] text-ink-secondary",
  legendItem: "inline-flex items-center gap-1 tabular-nums",
  legendSwatch: "inline-block h-[11px] w-[2.5px] rounded-[1px]",
  // A host or organization group
  group: "mb-2.5 rounded-lg border border-line bg-surface data-motion-clip:overflow-hidden",
  groupScroll: "mb-0 border-t border-line",
  hostSummary:
    "group/host flex w-full cursor-pointer flex-col gap-2 rounded-[7px] border-0 bg-transparent px-3 py-2.5 text-start text-inherit [font:inherit] hover:bg-[color-mix(in_srgb,var(--text-primary)_3%,transparent)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-series-1",
  hostHeaderRow: "flex flex-wrap items-center justify-between gap-x-3.5 gap-y-1.5",
  hostIdentity: "inline-flex flex-wrap items-center gap-2",
  chevron:
    "inline-block size-0 shrink-0 border-y-[4.5px] border-l-[6px] border-y-transparent border-l-ink-secondary [transition:transform_0.14s_ease] group-open/org:[transform:rotate(90deg)] group-aria-expanded/host:[transform:rotate(90deg)]",
  groupName: "text-[0.95rem] tracking-[-0.01em]",
  countRunning:
    "inline-flex items-center rounded-full px-2 py-px text-[0.78rem] font-semibold text-ink tabular-nums bg-[color-mix(in_srgb,var(--series-1)_14%,transparent)]",
  countQueued:
    "inline-flex items-center rounded-full px-2 py-px text-[0.78rem] font-semibold text-ink tabular-nums bg-[color-mix(in_srgb,var(--warning)_22%,transparent)]",
  countFailed:
    "inline-flex items-center rounded-full px-2 py-px text-[0.78rem] font-semibold text-ink tabular-nums bg-[color-mix(in_srgb,var(--series-3)_20%,transparent)]",
  hostHold:
    "inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--warning)_55%,transparent)] bg-[color-mix(in_srgb,var(--warning)_22%,transparent)] px-2 py-px text-[0.74rem] font-semibold tracking-[0.03em] text-ink uppercase",
  heartbeat: "inline-flex items-center gap-1.5 text-[0.8rem] whitespace-nowrap tabular-nums",
  heartbeatDot: "size-[7px] shrink-0 rounded-full",
  expandCue: "text-[0.78rem] text-ink-secondary group-aria-expanded/host:hidden",
  laneStrip: "flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-line pt-1.5",
  laneStripLabel:
    "mr-0.5 text-[0.72rem] font-semibold tracking-[0.04em] whitespace-nowrap text-ink-secondary uppercase phone:basis-full",
  laneChip:
    "inline-flex max-w-full flex-nowrap items-center gap-x-[7px] gap-y-1 rounded-md border bg-page px-[9px] py-[3px] text-[0.8rem] tabular-nums phone:flex-wrap phone:px-2 phone:py-1",
  laneFresh: "border-line",
  laneStale:
    "border-dashed border-[color-mix(in_srgb,var(--warning)_60%,transparent)] opacity-[0.82]",
  laneGroup: "inline-flex items-center gap-1.5 whitespace-nowrap",
  laneName: "font-semibold text-ink",
  laneBar: `${PROGRESS_BASE} h-1.5 w-16 phone:w-12`,
  laneSlots: "text-ink-secondary",
  laneTag: "rounded px-[5px] py-0 text-[0.74rem] font-medium",
  laneStarting: "bg-[color-mix(in_srgb,var(--series-1)_14%,transparent)] text-ink-secondary",
  laneQueued: "bg-[color-mix(in_srgb,var(--warning)_18%,transparent)] text-ink",
  laneTagStale: "bg-[color-mix(in_srgb,var(--warning)_16%,transparent)] text-ink-secondary",
  orgSummary:
    "flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[7px] px-3 py-2.5 hover:bg-[color-mix(in_srgb,var(--text-primary)_3%,transparent)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-series-1 [&::-webkit-details-marker]:hidden",
  orgIdentity: "inline-flex shrink-0 items-center gap-2",
  orgLanes: "inline-flex min-w-0 flex-auto flex-wrap items-center gap-1.5",
  orgLanePill:
    "inline-flex items-center gap-1.5 rounded-md border bg-page px-2 py-0.5 text-[0.78rem] whitespace-nowrap tabular-nums",
  orgLaneBar: `${PROGRESS_BASE} h-[5px] w-[34px]`,
  orgLaneFallback:
    "rounded-md border border-dashed border-line px-[7px] py-px text-[0.78rem] whitespace-nowrap text-ink-secondary",
  orgSignals:
    "ml-auto inline-flex shrink-0 items-center gap-2.5 text-[0.8rem] whitespace-nowrap tabular-nums cards:ml-0 cards:basis-full",
  healthWarn:
    "rounded-full bg-[color-mix(in_srgb,var(--warning)_22%,transparent)] px-[7px] py-px text-[0.76rem] font-semibold text-ink",
  healthSevere:
    "rounded-full bg-[color-mix(in_srgb,var(--series-3)_22%,transparent)] px-[7px] py-px text-[0.76rem] font-semibold text-ink",
  healthStale:
    "rounded-full bg-[color-mix(in_srgb,var(--text-secondary)_16%,transparent)] px-[7px] py-px text-[0.76rem] font-semibold text-ink-secondary",
  healthNominal: "rounded-full p-0 text-[0.76rem] font-medium text-ink-secondary",
  // The job table. From 720px down every row is a card.
  jobsTable:
    "w-full min-w-[620px] table-fixed border-collapse cards:block cards:min-w-0 cards:table-auto",
  jobsHead:
    "cards:absolute cards:size-px cards:overflow-hidden cards:whitespace-nowrap cards:[clip-path:inset(50%)]",
  jobsBody: "cards:block",
  jobsTh:
    "border-b border-line text-left align-top px-2.5 py-[5px] text-[0.8rem] text-ink-secondary",
  jobRow:
    "hover:bg-[color-mix(in_srgb,var(--text-primary)_3.5%,transparent)] cards:grid cards:grid-cols-[minmax(0,1fr)_auto] cards:gap-x-2.5 cards:gap-y-1.5 cards:border-b cards:border-line cards:py-2.5 cards:pr-3 cards:[box-shadow:inset_3px_0_0_var(--row-accent)]",
  jobRowFlat: "cards:pl-3.5",
  jobRowTree: "cards:tree-inset-3",
  jobTd:
    "border-b border-line text-left align-top px-2.5 py-[5px] cards:block cards:w-auto cards:min-w-0 cards:border-0 cards:p-0",
  jobTdFirst: "pl-[13px] [box-shadow:inset_3px_0_0_var(--row-accent)] cards:shadow-none",
  jobTdFirstTree:
    "border-b border-line py-[5px] pr-2.5 text-left align-top tree-inset-3 tree-guide-3 [box-shadow:inset_3px_0_0_var(--row-accent)] cards:block cards:w-auto cards:min-w-0 cards:border-0 cards:bg-none cards:p-0 cards:shadow-none",
  subheadRow:
    "hover:bg-[color-mix(in_srgb,var(--text-primary)_3.5%,transparent)] cards:block cards:border-b cards:border-line cards:p-0",
  subheadCell:
    "border-b border-line p-0 text-left align-top cards:block cards:w-auto cards:min-w-0",
  jobSuccess:
    "[--job-result-color:var(--series-2)] bg-[color-mix(in_srgb,var(--series-2)_16%,transparent)]",
  jobEnded:
    "[--job-result-color:var(--text-secondary)] bg-[color-mix(in_srgb,var(--text-secondary)_16%,transparent)]",
  jobResult: "font-bold text-[color:var(--job-result-color)]",
  jobEntering: "bg-entering text-entering-ink [&_a]:text-inherit",
  motionClip: "overflow-hidden",
  // Job cells
  cellStack: "flex min-w-0 flex-col gap-1",
  cellLine: "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-[5px]",
  jobSecondary:
    "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-[5px] text-[0.76rem] text-ink-secondary",
  repoPill:
    "inline-flex items-center rounded-[5px] border border-line bg-page px-1.5 py-0 text-[0.76rem] font-semibold whitespace-nowrap text-ink",
  jobTitle: "line-clamp-2 min-w-0 text-[0.88rem] wrap-anywhere",
  jobWorkflow: "font-normal text-ink-secondary",
  statusDot: "size-[7px] shrink-0 rounded-full bg-[var(--row-accent)]",
  statusDotQueued: "size-[7px] shrink-0 rounded-full border-[1.5px] border-warning bg-transparent",
  refPill:
    "inline-block max-w-[150px] truncate rounded bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-[5px] py-0 text-ink no-underline",
  refPillPr:
    "inline-block max-w-[150px] truncate rounded bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] px-[5px] py-0 font-semibold text-series-1 no-underline",
  jobSha: `${CODE} text-[0.74rem] text-ink-secondary`,
  code: CODE,
  jobActor: "text-ink-secondary",
  placementPill:
    "inline-flex items-center rounded-[5px] px-[7px] py-px text-[0.76rem] font-semibold whitespace-nowrap",
  runnerDell: "bg-[color-mix(in_srgb,var(--series-1)_12%,transparent)] text-ink",
  runnerHosted: "bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] text-ink-secondary",
  runnerQueued: "bg-[color-mix(in_srgb,var(--warning)_22%,transparent)] text-ink",
  conclusionSuccess: "bg-[color-mix(in_srgb,var(--series-2)_18%,transparent)] text-ink",
  conclusionFailure: "bg-[color-mix(in_srgb,var(--series-3)_20%,transparent)] text-ink",
  conclusionNeutral:
    "bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] text-ink-secondary",
  labelChip:
    "rounded border border-line px-[5px] py-0 text-[0.72rem] whitespace-nowrap text-ink-secondary",
  waitMeta: "text-[0.74rem] text-ink-secondary tabular-nums",
  waitMetaWarn: "text-[0.74rem] font-semibold text-ink tabular-nums",
  stepTop: "flex items-center gap-[7px]",
  stepTrack:
    "relative inline-block h-[5px] max-w-24 flex-[1_1_64px] overflow-hidden rounded-full bg-grid",
  stepFill: "absolute inset-y-0 left-0 w-[var(--step-pct,0%)] rounded-full",
  stepLabel: "text-[0.78rem] text-ink-secondary",
  stepLabelFailed: "line-clamp-2 text-[0.78rem] font-semibold wrap-anywhere text-series-3",
  stepCounter: "text-[0.74rem] font-semibold whitespace-nowrap text-ink-secondary tabular-nums",
  links: "inline-flex flex-nowrap items-center gap-2 whitespace-nowrap",
  actionPill: `inline-flex items-center rounded-[5px] border border-line bg-page px-[7px] py-0.5 text-[0.76rem] whitespace-nowrap no-underline ${LINK_COLOR} hover:border-series-1`,
  link: `${LINK_COLOR} underline`,
  // Runtime cell
  runtime: "flex max-w-full min-w-0 flex-col gap-[3px] tabular-nums",
  runtimeMain: "flex flex-wrap items-center gap-x-[7px] gap-y-1",
  runtimeValue: "min-w-[3.8em] font-semibold text-ink",
  runtimeTrack:
    "relative inline-block h-[7px] w-[84px] shrink-0 overflow-visible rounded-full bg-grid",
  runtimeP95Band:
    "pointer-events-none absolute inset-y-0 left-[var(--p50-pct,0%)] w-[var(--p95-width,0%)] bg-[color-mix(in_srgb,var(--series-3)_18%,transparent)]",
  runtimeFill:
    "absolute inset-y-0 left-0 w-[var(--fill-pct,0%)] rounded-full bg-[var(--runtime-fill,var(--series-2))]",
  markerP50:
    "pointer-events-none absolute -inset-y-0.5 left-[var(--p50-pct,0%)] w-[1.5px] -translate-x-1/2 rounded-[1px] bg-ink [box-shadow:0_0_0_1px_var(--surface-1)]",
  markerP95:
    "pointer-events-none absolute -inset-y-0.5 left-[var(--p95-pct,0%)] w-0.5 -translate-x-1/2 rounded-[1px] bg-series-3 [box-shadow:0_0_0_1px_var(--surface-1)]",
  runtimeTag:
    "rounded bg-[color-mix(in_srgb,var(--runtime-fill,var(--warning))_20%,transparent)] px-[5px] py-0 text-[0.7rem] font-semibold text-ink",
  runtimeMeta: "text-[0.74rem] leading-[1.3] wrap-anywhere text-ink-secondary",
  eta: "font-semibold text-ink",
  etaOverdue: "font-semibold text-series-3",
} as const;
