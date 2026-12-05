// Cells shared by the active and completed attestation tables.
import type { ReactElement } from "react";

import {
  computeRowStages,
  isOverTypical,
  latency,
  type MergedCompletedRow,
  ratioToBaseline,
  shortSha,
} from "../../attestation-model";
import { formatClock, formatDate, formatDateTimeTooltip } from "../../time";
import { cn } from "../cn";
import { BAR, BAR_FILL, PROGRESS_BASE, TIMING_BASE } from "../ui/dashboard";
import {
  CELL_STACK,
  CELL_SUB,
  INSPECT_BUTTON,
  MONO,
  NUM,
  STAGE_FILL,
  TD,
  TEXT_WARN,
} from "./styles";

function present(value: string | null | undefined): value is string {
  return value !== null && value !== undefined;
}

/** Duration against the 24h p50: a bar when a baseline exists, and a ratio pill from 1.5×. */
export function DurationBar(props: {
  readonly durationMs: number;
  readonly baselineMs: number | null;
}): ReactElement {
  const { durationMs, baselineMs } = props;
  const over = isOverTypical(durationMs, baselineMs);
  const ratio = ratioToBaseline(durationMs, baselineMs);
  const hasBar = baselineMs !== null && baselineMs > 0;
  const max = Math.max((baselineMs ?? 0) * 2.5, 1);
  const label = `Duration ${latency(durationMs)}, 24h p50 ${latency(baselineMs)}`;
  return (
    <span className={`${TIMING_BASE} gap-x-1.5`} title={hasBar ? label : undefined}>
      {hasBar && (
        <span className={`${BAR} ${over ? BAR_FILL.warning : BAR_FILL.runtime}`}>
          <progress
            className={`${PROGRESS_BASE} h-[7px] w-[62px]`}
            max={max}
            value={Math.min(durationMs, max)}
            aria-label={label}
          />
        </span>
      )}
      <span className={NUM}>{latency(durationMs)}</span>
      {ratio !== null && ratio >= 1.5 && (
        <span
          className={cn(
            "rounded-full border px-[5px] py-px text-[11px] font-semibold",
            over
              ? "border-[color-mix(in_srgb,var(--warning)_60%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_16%,var(--page))] text-warning-ink"
              : "border-line bg-page text-ink-secondary",
          )}
        >
          {`${ratio.toFixed(1)}×`}
        </span>
      )}
    </span>
  );
}

/** Five-segment bar of where a completed run spent its time, with the dominant stage named. */
export function StageMicroBar({ row }: { readonly row: MergedCompletedRow }): ReactElement {
  const seg = computeRowStages(row);
  const parts = [
    [seg.lockMs, "lock", "Lock"],
    [seg.prepareMs, "prepare", "Prep"],
    [seg.commandMs, "command", "Exec"],
    [seg.postprocessMs, "post", "Post"],
    [seg.publishMs, "publish", "Pub"],
  ] as const;
  // The first of equally long stages wins; with no time at all, name Execute.
  let dominant: (typeof parts)[number] | undefined;
  for (const part of parts) if (part[0] > (dominant?.[0] ?? -1)) dominant = part;
  const dominantPct =
    seg.totalMs > 0 ? Math.round((Math.max(0, dominant?.[0] ?? 0) / seg.totalMs) * 100) : 0;
  const lockHeavy = seg.lockMs >= 2000;
  return (
    <div className="flex min-w-20 flex-col gap-[3px]">
      <div
        className="flex h-[7px] w-20 gap-px overflow-hidden rounded-full bg-grid"
        title={`Lock ${latency(seg.lockMs)} · Prep ${latency(seg.prepareMs)} · Exec ${latency(seg.commandMs)} · Post ${latency(seg.postprocessMs)} · Pub ${latency(seg.publishMs)}`}
      >
        {parts.map(
          ([ms, stage, label]) =>
            ms > 0 && (
              <span
                key={label}
                className={`block h-full ${STAGE_FILL[stage]}`}
                style={{ width: `${Math.max(2, (ms / seg.totalMs) * 100).toFixed(1)}%` }}
              />
            ),
        )}
      </div>
      <span
        className={cn(
          "text-[11px] whitespace-nowrap tabular-nums",
          lockHeavy ? TEXT_WARN : "text-ink-secondary",
        )}
      >
        {lockHeavy
          ? `Lock ${latency(seg.lockMs)}`
          : `${dominant?.[2] ?? "Exec"} ${String(dominantPct)}%`}
      </span>
    </div>
  );
}

export function RepoCell(props: {
  readonly repo: string | null | undefined;
  readonly crate: string | null | undefined;
  readonly target: string | null | undefined;
  /** Shown when neither a repository nor a crate is known. */
  readonly fallback: string;
}): ReactElement {
  const { repo, crate, target } = props;
  const sub: string[] = [];
  if (present(repo) && present(crate)) sub.push(crate);
  if (present(target)) sub.push(target);
  return (
    <div className={CELL_STACK}>
      <strong className="font-semibold whitespace-nowrap text-ink">
        {repo ?? crate ?? props.fallback}
      </strong>
      {sub.length > 0 && <span className={`text-[11px] ${CELL_SUB}`}>{sub.join(" · ")}</span>}
    </div>
  );
}

export function RefCell(props: {
  readonly branch: string | null | undefined;
  readonly commit: string | null | undefined;
  readonly kind?: "paired" | "gate" | undefined;
}): ReactElement {
  const { commit, kind } = props;
  return (
    <div className={CELL_STACK}>
      <div className="inline-flex items-center gap-[5px] whitespace-nowrap">
        <span className="max-w-[16ch] overflow-hidden text-ellipsis text-ink">
          {props.branch ?? "—"}
        </span>
        {present(commit) && (
          <code
            className={`rounded border border-line bg-page px-[5px] py-px text-ink-secondary ${MONO}`}
            title={commit}
          >
            {shortSha(commit)}
          </code>
        )}
      </div>
      {kind !== undefined && (
        <span className={cn("text-[10.5px]", kind === "gate" ? "text-series-2" : "text-ink-muted")}>
          {kind === "gate" ? "Remote gate" : "Paired worker"}
        </span>
      )}
    </div>
  );
}

export function TimeCell({ unixMs }: { readonly unixMs: number }): ReactElement {
  return (
    <span className={NUM} data-attest="time-cell" title={formatDateTimeTooltip(unixMs)}>
      {formatClock(unixMs)}
    </span>
  );
}

/** Clock over date, for the inspector. */
export function TimestampStack({ unixMs }: { readonly unixMs: number }): ReactElement {
  return (
    <div
      className="flex flex-col gap-px"
      data-attest="ts-stack"
      title={formatDateTimeTooltip(unixMs)}
    >
      <span className="font-medium whitespace-nowrap" data-ts="local">
        {formatClock(unixMs)}
      </span>
      <span className="font-code text-[11px] whitespace-nowrap text-ink-secondary" data-ts="date">
        {formatDate(unixMs)}
      </span>
    </div>
  );
}

/** The last cell of a row: the inspector toggle, and how many stderr lines were captured. */
export function InspectCell(props: {
  readonly open: boolean;
  readonly lineCount: number;
  readonly stderrCount: number;
  readonly onToggle: () => void;
}): ReactElement {
  const closed = props.lineCount > 0 ? `Inspect (${String(props.lineCount)})` : "Inspect";
  return (
    <td
      className={`${TD} min-w-[110px] whitespace-nowrap compact:col-start-2 compact:row-start-1 compact:min-w-0 compact:justify-self-end`}
      data-label="Output"
    >
      <button
        type="button"
        className={INSPECT_BUTTON}
        data-attest="inspect"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        {props.open ? "Hide" : closed}
      </button>
      {props.stderrCount > 0 && (
        <span className="ml-[5px] text-[10.5px] font-semibold text-danger-ink">{`${String(props.stderrCount)} err`}</span>
      )}
    </td>
  );
}

export function AttrItem(props: {
  readonly label: string;
  readonly children: ReactElement | string;
  readonly mono?: boolean;
  readonly title?: string | undefined;
  readonly className?: string;
}): ReactElement {
  return (
    <div className={cn("min-w-0", props.className)} data-attest="attr">
      <dt className="mb-0.5 text-[11px] text-ink-muted">{props.label}</dt>
      <dd
        className={cn(
          "m-0 text-[12px] wrap-break-word text-ink tabular-nums",
          props.mono === true && "font-code",
        )}
        title={props.title}
      >
        {props.children}
      </dd>
    </div>
  );
}
