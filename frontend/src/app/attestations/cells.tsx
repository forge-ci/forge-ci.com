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
    <span className="ops-timing" title={hasBar ? label : undefined}>
      {hasBar && (
        <span className={cn("ops-bar ops-baseline", over && "ops-warning")}>
          <progress max={max} value={Math.min(durationMs, max)} aria-label={label} />
        </span>
      )}
      <span className="attest-dur-value">{latency(durationMs)}</span>
      {ratio !== null && ratio >= 1.5 && (
        <span className={cn("attest-ratio-pill", over && "attest-ratio-warn")}>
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
    [seg.lockMs, "attest-seg-lock", "Lock"],
    [seg.prepareMs, "attest-seg-prepare", "Prep"],
    [seg.commandMs, "attest-seg-command", "Exec"],
    [seg.postprocessMs, "attest-seg-post", "Post"],
    [seg.publishMs, "attest-seg-publish", "Pub"],
  ] as const;
  // The first of equally long stages wins; with no time at all, name Execute.
  let dominant: (typeof parts)[number] | undefined;
  for (const part of parts) if (part[0] > (dominant?.[0] ?? -1)) dominant = part;
  const dominantPct =
    seg.totalMs > 0 ? Math.round((Math.max(0, dominant?.[0] ?? 0) / seg.totalMs) * 100) : 0;
  const lockHeavy = seg.lockMs >= 2000;
  return (
    <div className="attest-stage-split">
      <div
        className="attest-micro-track"
        title={`Lock ${latency(seg.lockMs)} · Prep ${latency(seg.prepareMs)} · Exec ${latency(seg.commandMs)} · Post ${latency(seg.postprocessMs)} · Pub ${latency(seg.publishMs)}`}
      >
        {parts.map(
          ([ms, cls, label]) =>
            ms > 0 && (
              <span
                key={label}
                className={`attest-micro-seg ${cls}`}
                style={{ width: `${Math.max(2, (ms / seg.totalMs) * 100).toFixed(1)}%` }}
              />
            ),
        )}
      </div>
      <span className={cn("attest-micro-caption", lockHeavy && "attest-text-warn")}>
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
    <div className="attest-cell-stack">
      <strong className="attest-repo-name">{repo ?? crate ?? props.fallback}</strong>
      {sub.length > 0 && <span className="attest-cell-sub">{sub.join(" · ")}</span>}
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
    <div className="attest-cell-stack">
      <div className="attest-ref-line">
        <span className="attest-branch">{props.branch ?? "—"}</span>
        {present(commit) && (
          <code className="attest-sha" title={commit}>
            {shortSha(commit)}
          </code>
        )}
      </div>
      {kind !== undefined && (
        <span className={`attest-kind-tag attest-kind-${kind}`}>
          {kind === "gate" ? "Remote gate" : "Paired worker"}
        </span>
      )}
    </div>
  );
}

export function TimeCell({ unixMs }: { readonly unixMs: number }): ReactElement {
  return (
    <span className="attest-time-cell" title={formatDateTimeTooltip(unixMs)}>
      {formatClock(unixMs)}
    </span>
  );
}

/** Clock over date, for the inspector. */
export function TimestampStack({ unixMs }: { readonly unixMs: number }): ReactElement {
  return (
    <div className="attest-ts-stack" title={formatDateTimeTooltip(unixMs)}>
      <span className="attest-ts-local">{formatClock(unixMs)}</span>
      <span className="attest-ts-date attest-mono">{formatDate(unixMs)}</span>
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
    <td className="attest-actions-cell attest-col-actions" data-label="Output">
      <button
        type="button"
        className="attest-inspect-btn"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        {props.open ? "Hide" : closed}
      </button>
      {props.stderrCount > 0 && (
        <span className="attest-stderr-chip">{`${String(props.stderrCount)} err`}</span>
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
    <div className={cn("attest-attr-item", props.className)}>
      <dt>{props.label}</dt>
      <dd className={props.mono === true ? "attest-mono" : undefined} title={props.title}>
        {props.children}
      </dd>
    </div>
  );
}
