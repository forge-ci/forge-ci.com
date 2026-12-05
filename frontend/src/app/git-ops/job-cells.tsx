// The five cells of a job row: Job, Runner, Progress, Runtime, Actions.
import type { ReactElement } from "react";

import type { EnhancedJobRowView, JobRowTone, StepProgressView } from "../../git-ops-view";
import { cn } from "../cn";
import { RuntimeCell } from "./runtime-cell";
import { styles } from "./styles";

const CONCLUSION_TONE_CLASS: Partial<Record<JobRowTone, string>> = {
  finished_success: styles.conclusionSuccess,
  finished_failure: styles.conclusionFailure,
  finished_neutral: styles.conclusionNeutral,
};

interface RowProps {
  readonly row: EnhancedJobRowView;
}

function ExternalLink(props: {
  readonly href: string;
  readonly label: string;
  readonly className: string;
  readonly children: string;
}): ReactElement {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={props.label}
      className={props.className}
    >
      {props.children}
    </a>
  );
}

function JobRef({ row }: RowProps): ReactElement {
  if (row.prNumber === null) {
    return (
      <span className={styles.refPill} title={row.refLabel}>
        {row.refLabel}
      </span>
    );
  }
  return (
    <ExternalLink
      href={`https://github.com/${row.repoFull}/pull/${String(row.prNumber)}`}
      label={`${row.refLabel} in ${row.repoFull}`}
      className={styles.refPillPr}
    >
      {row.refLabel}
    </ExternalLink>
  );
}

export function JobCell({ row }: RowProps): ReactElement {
  const title =
    row.workflowPrefix === null ? row.jobName : `${row.workflowPrefix} › ${row.jobName}`;
  return (
    <div className={styles.cellStack}>
      <div className={styles.cellLine}>
        <span className={styles.repoPill} title={row.repoFull}>
          {row.repoDisplay}
        </span>
        <span className={styles.jobTitle} title={title}>
          {row.workflowPrefix !== null && (
            <span className={styles.jobWorkflow}>{`${row.workflowPrefix} › `}</span>
          )}
          <strong>{row.jobName}</strong>
        </span>
        {row.stale && <span className={`${styles.laneTag} ${styles.laneQueued}`}>stale</span>}
      </div>
      <div className={styles.jobSecondary}>
        <span
          className={row.tone === "queued" ? styles.statusDotQueued : styles.statusDot}
          aria-hidden="true"
        />
        <JobRef row={row} />
        {row.shortSha !== null && (
          <code className={styles.jobSha} title={row.fullSha ?? undefined}>
            {row.shortSha}
          </code>
        )}
        {row.actor !== null && <span className={styles.jobActor}>{row.actor}</span>}
      </div>
    </div>
  );
}

function RunnerPlacement({ row }: RowProps): ReactElement {
  const placement = row.placement;
  if (row.state === "finished") {
    return (
      <span className={cn(styles.placementPill, CONCLUSION_TONE_CLASS[row.tone])}>
        {(row.conclusion ?? "finished").replaceAll("_", " ")}
      </span>
    );
  }
  if (placement.kind === "queued") {
    return (
      <>
        <span className={`${styles.placementPill} ${styles.runnerQueued}`}>Queued</span>
        {placement.visibleLabels.map((label) => (
          <span key={label} className={styles.labelChip}>
            {label}
          </span>
        ))}
        {placement.overflowCount > 0 && (
          <span className={styles.labelChip} title={placement.allLabelsTooltip}>
            {`+${String(placement.overflowCount)}`}
          </span>
        )}
      </>
    );
  }
  if (placement.kind === "dell") {
    return (
      <span
        className={`${styles.placementPill} ${styles.runnerDell}`}
        title={`${placement.host} · ${placement.slot}`}
      >
        <code className={styles.code}>
          {placement.showHost ? `${placement.shortHost} · ${placement.slot}` : placement.slot}
        </code>
      </span>
    );
  }
  return (
    <span className={`${styles.placementPill} ${styles.runnerHosted}`}>{placement.label}</span>
  );
}

export function RunnerCell({ row }: RowProps): ReactElement {
  return (
    <div className={styles.cellStack}>
      <div className={styles.cellLine}>
        <RunnerPlacement row={row} />
      </div>
      {row.notableWait !== null ? (
        <span className={row.notableWait.warn ? styles.waitMetaWarn : styles.waitMeta}>
          {row.notableWait.text}
        </span>
      ) : (
        row.completedAgeText !== null && (
          <span className={styles.waitMeta}>{row.completedAgeText}</span>
        )
      )}
    </div>
  );
}

function StepTrack(props: {
  readonly pct: number;
  /** Background of the fill; the series color unless the step is waiting. */
  readonly tone?: string;
}): ReactElement {
  return (
    <span className={styles.stepTrack} aria-hidden="true">
      <span
        className={`${styles.stepFill} ${props.tone ?? "bg-series-1"}`}
        style={{ "--step-pct": `${String(props.pct)}%` }}
      />
    </span>
  );
}

export function StepCell({ view }: { readonly view: StepProgressView }): ReactElement {
  if (view.kind === "running") {
    const title =
      view.counterText === null ? view.stepText : `${view.counterText} ${view.stepText}`;
    return (
      <div className={styles.cellStack}>
        <div className={styles.stepTop}>
          {view.total > 0 && <StepTrack pct={view.fillPct} />}
          {view.counterText !== null && (
            <span className={styles.stepCounter}>{view.counterText}</span>
          )}
        </div>
        <span className={`${styles.stepLabel} line-clamp-2 wrap-anywhere`} title={title}>
          {view.stepText}
        </span>
      </div>
    );
  }
  if (view.kind === "queued") {
    return (
      <div className={styles.cellStack}>
        <div className={styles.stepTop}>
          <StepTrack pct={view.fillPct} tone={view.warn ? "bg-warning" : "bg-series-2"} />
        </div>
        <span className={styles.stepLabel}>{view.label}</span>
      </div>
    );
  }
  return (
    <div className={styles.cellStack}>
      <span
        className={view.failedStep === null ? styles.stepLabel : styles.stepLabelFailed}
        title={view.summaryText}
      >
        {view.summaryText}
      </span>
    </div>
  );
}

export function ActionsCell({ row }: RowProps): ReactElement {
  const subject = `${row.repoFull} ${row.jobName}`;
  return (
    <span className={styles.links}>
      <ExternalLink href={row.runUrl} label={`Run ↗ for ${subject}`} className={styles.actionPill}>
        Run ↗
      </ExternalLink>
      <ExternalLink
        href={row.logsUrl}
        label={`Logs ↗ for ${subject}`}
        className={styles.actionPill}
      >
        Logs ↗
      </ExternalLink>
    </span>
  );
}

export { RuntimeCell };
