// The five cells of a job row: Job, Runner, Progress, Runtime, Actions.
//
// Shared pills and bars still take their look from git-ops.module.css; the
// other Git Ops tables render the same atoms until they are ported too.
import type { ReactElement } from "react";

import type { EnhancedJobRowView, JobRowTone, StepProgressView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { cn } from "../cn";
import { RuntimeCell } from "./runtime-cell";

const CONCLUSION_TONE_CLASS: Partial<Record<JobRowTone, string>> = {
  finished_success: styles.opsConclusionFinishedSuccess,
  finished_failure: styles.opsConclusionFinishedFailure,
  finished_neutral: styles.opsConclusionFinishedNeutral,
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
      <span className={styles.opsRefPill} title={row.refLabel}>
        {row.refLabel}
      </span>
    );
  }
  return (
    <ExternalLink
      href={`https://github.com/${row.repoFull}/pull/${String(row.prNumber)}`}
      label={`${row.refLabel} in ${row.repoFull}`}
      className={`${styles.opsRefPill} ${styles.opsRefPr}`}
    >
      {row.refLabel}
    </ExternalLink>
  );
}

export function JobCell({ row }: RowProps): ReactElement {
  const title =
    row.workflowPrefix === null ? row.jobName : `${row.workflowPrefix} › ${row.jobName}`;
  return (
    <div className={styles.opsJobCell}>
      <div className={styles.opsJobPrimary}>
        <span className={styles.opsRepoPill} title={row.repoFull}>
          {row.repoDisplay}
        </span>
        <span className={`${styles.opsJobTitle} ${styles.opsClamp2}`} title={title}>
          {row.workflowPrefix !== null && (
            <span className={styles.opsJobWorkflow}>{`${row.workflowPrefix} › `}</span>
          )}
          <strong>{row.jobName}</strong>
        </span>
        {row.stale && <span className={`${styles.opsLaneTag} ${styles.opsLaneQueued}`}>stale</span>}
      </div>
      <div className={styles.opsJobSecondary}>
        <span
          className={cn(styles.opsStatusDot, row.tone === "queued" && styles.opsDotQueued)}
          aria-hidden="true"
        />
        <JobRef row={row} />
        {row.shortSha !== null && (
          <code className={styles.opsJobSha} title={row.fullSha ?? undefined}>
            {row.shortSha}
          </code>
        )}
        {row.actor !== null && <span className={styles.opsJobActor}>{row.actor}</span>}
      </div>
    </div>
  );
}

function RunnerPlacement({ row }: RowProps): ReactElement {
  const placement = row.placement;
  if (row.state === "finished") {
    return (
      <span className={cn(styles.opsConclusionPill, CONCLUSION_TONE_CLASS[row.tone])}>
        {(row.conclusion ?? "finished").replaceAll("_", " ")}
      </span>
    );
  }
  if (placement.kind === "queued") {
    return (
      <>
        <span className={`${styles.opsRunnerPill} ${styles.opsRunnerQueued}`}>Queued</span>
        {placement.visibleLabels.map((label) => (
          <span key={label} className={styles.opsLabelChip}>
            {label}
          </span>
        ))}
        {placement.overflowCount > 0 && (
          <span className={styles.opsLabelChip} title={placement.allLabelsTooltip}>
            {`+${String(placement.overflowCount)}`}
          </span>
        )}
      </>
    );
  }
  if (placement.kind === "dell") {
    return (
      <span
        className={`${styles.opsRunnerPill} ${styles.opsRunnerDell}`}
        title={`${placement.host} · ${placement.slot}`}
      >
        <code>
          {placement.showHost ? `${placement.shortHost} · ${placement.slot}` : placement.slot}
        </code>
      </span>
    );
  }
  return (
    <span className={`${styles.opsRunnerPill} ${styles.opsRunnerHosted}`}>{placement.label}</span>
  );
}

export function RunnerCell({ row }: RowProps): ReactElement {
  return (
    <div className={styles.opsRunnerCell}>
      <div className={styles.opsRunnerPrimary}>
        <RunnerPlacement row={row} />
      </div>
      {row.notableWait !== null ? (
        <span className={cn(styles.opsWaitMeta, row.notableWait.warn && styles.opsWaitWarn)}>
          {row.notableWait.text}
        </span>
      ) : (
        row.completedAgeText !== null && (
          <span className={styles.opsWaitMeta}>{row.completedAgeText}</span>
        )
      )}
    </div>
  );
}

function StepTrack(props: { readonly pct: number; readonly tone?: string }): ReactElement {
  return (
    <span className={styles.opsStepTrack} aria-hidden="true">
      <span
        className={cn(styles.opsStepFill, props.tone)}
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
      <div className={styles.opsStepCell}>
        <div className={styles.opsStepTop}>
          {view.total > 0 && <StepTrack pct={view.fillPct} />}
          {view.counterText !== null && (
            <span className={styles.opsStepCounter}>{view.counterText}</span>
          )}
        </div>
        <span className={`${styles.opsStepLabel} ${styles.opsClamp2}`} title={title}>
          {view.stepText}
        </span>
      </div>
    );
  }
  if (view.kind === "queued") {
    return (
      <div className={styles.opsStepCell}>
        <div className={styles.opsStepTop}>
          <StepTrack
            pct={view.fillPct}
            tone={view.warn ? styles.opsStepWarn : styles.opsStepWait}
          />
        </div>
        <span className={styles.opsStepLabel}>{view.label}</span>
      </div>
    );
  }
  return (
    <div className={styles.opsStepCell}>
      <span
        className={cn(
          styles.opsStepLabel,
          view.failedStep !== null && styles.opsStepFailed,
          view.failedStep !== null && styles.opsClamp2,
        )}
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
    <span className={styles.opsLinks}>
      <ExternalLink
        href={row.runUrl}
        label={`Run ↗ for ${subject}`}
        className={styles.opsActionPill}
      >
        Run ↗
      </ExternalLink>
      <ExternalLink
        href={row.logsUrl}
        label={`Logs ↗ for ${subject}`}
        className={styles.opsActionPill}
      >
        Logs ↗
      </ExternalLink>
    </span>
  );
}

export { RuntimeCell };
