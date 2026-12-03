import { renderOrgLanePill, renderStepProgressBar } from "./git-ops-chips";
import { node, table, type TableColumnSpec } from "./git-ops-dom";
import type {
  EnhancedJobRowView,
  JobRowTone,
  OrgGroupView,
  RuntimeBand,
  RuntimeMetricView,
} from "./git-ops-view";
import styles from "./git-ops.module.css";

export const ENHANCED_COLUMNS: readonly TableColumnSpec[] = [
  { key: "job", className: styles.opsColJob },
  { key: "runner", className: styles.opsColRunner },
  { key: "step", className: styles.opsColStep },
  { key: "runtime", className: styles.opsColRuntime },
  { key: "links", className: styles.opsColLinks },
];

const RUNTIME_BAND_CLASS: Record<RuntimeBand, string> = {
  normal: styles.opsRuntimeNormal,
  elevated: styles.opsRuntimeElevated,
  over_typical: styles.opsRuntimeOverTypical,
  over_p95: styles.opsRuntimeOverP95,
  no_baseline: styles.opsRuntimeNoBaseline,
};

const ROW_TONE_CLASS: Record<JobRowTone, string> = {
  queued: styles.opsRowQueued,
  running_normal: styles.opsRowRunningNormal,
  running_elevated: styles.opsRowRunningElevated,
  running_over_typical: styles.opsRowRunningOverTypical,
  running_over_p95: styles.opsRowRunningOverP95,
  finished_success: styles.opsRowFinishedSuccess,
  finished_failure: styles.opsRowFinishedFailure,
  finished_neutral: styles.opsRowFinishedNeutral,
};

const CONCLUSION_TONE_CLASS: Partial<Record<JobRowTone, string>> = {
  finished_success: styles.opsConclusionFinishedSuccess,
  finished_failure: styles.opsConclusionFinishedFailure,
  finished_neutral: styles.opsConclusionFinishedNeutral,
};

const ORG_HEALTH_CLASS: Record<"slow" | "waiting" | "stale" | "nominal", string> = {
  slow: styles.opsHealthSlow,
  waiting: styles.opsHealthWaiting,
  stale: styles.opsHealthStale,
  nominal: styles.opsHealthNominal,
};

function externalLink(
  text: string,
  href: string,
  ariaLabel: string,
  className?: string,
): HTMLAnchorElement {
  const anchor = node("a", text);
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.setAttribute("aria-label", ariaLabel);
  if (className !== undefined) anchor.className = className;
  return anchor;
}

function renderRuntimeTrack(view: RuntimeMetricView, fillPct: number, p50Pct: number): HTMLElement {
  const track = node("span");
  track.className = styles.opsRuntimeTrack;
  track.setAttribute("role", "img");
  track.setAttribute("aria-label", view.ariaLabel);

  if (view.p95Pct !== null) {
    const p95Band = node("span");
    p95Band.className = styles.opsRuntimeP95Band;
    p95Band.style.left = `${String(p50Pct)}%`;
    p95Band.style.width = `${String(Math.max(0, view.p95Pct - p50Pct))}%`;
    track.append(p95Band);
  }

  const fill = node("span");
  fill.className = styles.opsRuntimeFill;
  fill.style.width = `${String(fillPct)}%`;
  track.append(fill);

  const p50Marker = node("span");
  p50Marker.className = `${styles.opsRuntimeMarker} ${styles.opsMarkerP50} ops-baseline`;
  p50Marker.style.left = `${String(p50Pct)}%`;
  track.append(p50Marker);

  if (view.p95Pct !== null) {
    const p95Marker = node("span");
    p95Marker.className = `${styles.opsRuntimeMarker} ${styles.opsMarkerP95}`;
    p95Marker.style.left = `${String(view.p95Pct)}%`;
    track.append(p95Marker);
  }

  return track;
}

export function renderRuntimeMetricCell(view: RuntimeMetricView, isQueued: boolean): HTMLElement {
  const container = node("div");
  container.className = `${styles.opsRuntime} ${RUNTIME_BAND_CLASS[view.band]}`;
  container.title = view.tooltip;

  const mainRow = node("div");
  mainRow.className = styles.opsRuntimeMain;
  const elapsed = node("span", isQueued ? `${view.primaryText} waiting` : view.primaryText);
  elapsed.className = styles.opsRuntimeValue;
  mainRow.append(elapsed);

  if (!isQueued && view.scaleMaxS !== null && view.fillPct !== null && view.p50Pct !== null) {
    mainRow.append(renderRuntimeTrack(view, view.fillPct, view.p50Pct));
  }

  if (!isQueued && view.statusTag !== null) {
    const tag = node("span", view.statusTag);
    tag.className = styles.opsRuntimeTag;
    mainRow.append(tag);
  }

  container.append(mainRow);

  if (view.baselineText !== null || view.eta !== null) {
    const meta = node("span");
    meta.className = styles.opsRuntimeMeta;
    if (view.baselineText !== null) {
      meta.append(view.baselineText);
    }
    if (view.eta !== null) {
      if (view.baselineText !== null) meta.append(" · ");
      const etaEl = node("span", view.eta.text);
      etaEl.className =
        view.eta.tone === "overdue"
          ? `${styles.opsRuntimeEta} ${styles.opsEtaOverdue}`
          : styles.opsRuntimeEta;
      etaEl.title = view.eta.tooltip;
      meta.append(etaEl);
    }
    container.append(meta);
  }

  return container;
}

function renderJobCell(row: EnhancedJobRowView): HTMLElement {
  const cell = node("div");
  cell.className = styles.opsJobCell;

  const primary = node("div");
  primary.className = styles.opsJobPrimary;
  const repoBadge = node("span", row.repoDisplay);
  repoBadge.className = styles.opsRepoPill;
  repoBadge.title = row.repoFull;
  primary.append(repoBadge);

  const titleWrap = node("span");
  titleWrap.className = `${styles.opsJobTitle} ${styles.opsClamp2}`;
  const fullTitle =
    row.workflowPrefix !== null ? `${row.workflowPrefix} › ${row.jobName}` : row.jobName;
  titleWrap.title = fullTitle;
  if (row.workflowPrefix !== null) {
    const wf = node("span", `${row.workflowPrefix} › `);
    wf.className = styles.opsJobWorkflow;
    titleWrap.append(wf);
  }
  const jobStrong = node("strong", row.jobName);
  titleWrap.append(jobStrong);
  primary.append(titleWrap);

  if (row.stale) {
    const staleTag = node("span", "stale");
    staleTag.className = `${styles.opsLaneTag} ${styles.opsLaneQueued}`;
    primary.append(staleTag);
  }

  const secondary = node("div");
  secondary.className = styles.opsJobSecondary;
  const dot = node("span");
  dot.className =
    row.tone === "queued" ? `${styles.opsStatusDot} ${styles.opsDotQueued}` : styles.opsStatusDot;
  dot.setAttribute("aria-hidden", "true");
  secondary.append(dot);

  if (row.prNumber !== null) {
    secondary.append(
      externalLink(
        row.refLabel,
        `https://github.com/${row.repoFull}/pull/${String(row.prNumber)}`,
        `${row.refLabel} in ${row.repoFull}`,
        `${styles.opsRefPill} ${styles.opsRefPr}`,
      ),
    );
  } else {
    const refPill = node("span", row.refLabel);
    refPill.className = styles.opsRefPill;
    refPill.title = row.refLabel;
    secondary.append(refPill);
  }

  if (row.shortSha !== null) {
    const sha = node("code", row.shortSha);
    sha.className = styles.opsJobSha;
    if (row.fullSha !== null) sha.title = row.fullSha;
    secondary.append(sha);
  }

  if (row.actor !== null) {
    const actor = node("span", row.actor);
    actor.className = styles.opsJobActor;
    secondary.append(actor);
  }

  cell.append(primary, secondary);
  return cell;
}

function renderRunnerCell(row: EnhancedJobRowView): HTMLElement {
  const cell = node("div");
  cell.className = styles.opsRunnerCell;

  const primary = node("div");
  primary.className = styles.opsRunnerPrimary;
  if (row.state === "finished") {
    const label = row.conclusion ?? "finished";
    const pill = node("span", label.replaceAll("_", " "));
    const toneClass = CONCLUSION_TONE_CLASS[row.tone];
    pill.className =
      toneClass !== undefined
        ? `${styles.opsConclusionPill} ${toneClass}`
        : styles.opsConclusionPill;
    primary.append(pill);
  } else if (row.placement.kind === "queued") {
    const queuedPill = node("span", "Queued");
    queuedPill.className = `${styles.opsRunnerPill} ${styles.opsRunnerQueued}`;
    primary.append(queuedPill);
    for (const label of row.placement.visibleLabels) {
      const tag = node("span", label);
      tag.className = styles.opsLabelChip;
      primary.append(tag);
    }
    if (row.placement.overflowCount > 0) {
      const more = node("span", `+${String(row.placement.overflowCount)}`);
      more.className = styles.opsLabelChip;
      more.title = row.placement.allLabelsTooltip;
      primary.append(more);
    }
  } else if (row.placement.kind === "dell") {
    const pill = node("span");
    pill.className = `${styles.opsRunnerPill} ${styles.opsRunnerDell}`;
    pill.title = `${row.placement.host} · ${row.placement.slot}`;
    const text = row.placement.showHost
      ? `${row.placement.shortHost} · ${row.placement.slot}`
      : row.placement.slot;
    pill.append(node("code", text));
    primary.append(pill);
  } else {
    const pill = node("span", row.placement.label);
    pill.className = `${styles.opsRunnerPill} ${styles.opsRunnerHosted}`;
    primary.append(pill);
  }
  cell.append(primary);

  if (row.notableWait !== null) {
    const wait = node("span", row.notableWait.text);
    wait.className = row.notableWait.warn
      ? `${styles.opsWaitMeta} ${styles.opsWaitWarn}`
      : styles.opsWaitMeta;
    cell.append(wait);
  } else if (row.completedAgeText !== null) {
    const age = node("span", row.completedAgeText);
    age.className = styles.opsWaitMeta;
    cell.append(age);
  }

  return cell;
}

function renderActionsCell(row: EnhancedJobRowView): HTMLElement {
  const wrap = node("span");
  wrap.className = styles.opsLinks;
  wrap.append(
    externalLink(
      "Run ↗",
      row.runUrl,
      `Run ↗ for ${row.repoFull} ${row.jobName}`,
      styles.opsActionPill,
    ),
    externalLink(
      "Logs ↗",
      row.logsUrl,
      `Logs ↗ for ${row.repoFull} ${row.jobName}`,
      styles.opsActionPill,
    ),
  );
  return wrap;
}

export function renderEnhancedJobsTable(rows: readonly EnhancedJobRowView[]): HTMLElement {
  const rendered = table(
    ["Job", "Runner", "Progress", "Runtime", "Actions"],
    rows.map((row) => [
      renderJobCell(row),
      renderRunnerCell(row),
      renderStepProgressBar(row.stepProgress),
      renderRuntimeMetricCell(row.runtime, row.state === "queued"),
      renderActionsCell(row),
    ]),
    ENHANCED_COLUMNS,
    { className: styles.opsJobsTable, explicitAriaRoles: true },
  );
  for (const [index, tr] of rendered.querySelectorAll("tbody tr").entries()) {
    const row = rows[index];
    if (row === undefined) continue;
    tr.className = `${styles.opsJobRow} ${ROW_TONE_CLASS[row.tone]}`;
    if (row.state === "running") {
      tr.setAttribute("data-running-job", row.key);
    }
  }
  return rendered;
}

function renderOrgCountPills(group: OrgGroupView, filtered: boolean): HTMLElement[] {
  const pills: HTMLElement[] = [];
  if (group.runningCount > 0) {
    const runningPill = node(
      "span",
      `${String(group.runningCount)} ${filtered ? "shown" : "running"}`,
    );
    runningPill.className = styles.opsHostCount;
    pills.push(runningPill);
  }
  if (group.queuedCount > 0) {
    const queuedPill = node("span", `${String(group.queuedCount)} queued`);
    queuedPill.className = styles.opsOrgCountQueued;
    pills.push(queuedPill);
  }
  if (group.runningCount === 0 && group.queuedCount === 0) {
    if (group.failedCount > 0) {
      const failedPill = node("span", `${String(group.failedCount)} failed`);
      failedPill.className = styles.opsOrgCountFailed;
      pills.push(failedPill);
    }
    if (group.finishedCount > 0) {
      const finPill = node("span", `${String(group.finishedCount)} finished`);
      finPill.className = styles.opsHostCount;
      pills.push(finPill);
    }
  }
  return pills;
}

function renderOrgLanes(group: OrgGroupView): HTMLElement {
  const lanesWrap = node("span");
  lanesWrap.className = styles.opsOrgLanes;
  if (group.lanes.length > 0) {
    lanesWrap.append(...group.lanes.map(renderOrgLanePill));
  } else if (group.laneFallback === "hosted") {
    const hosted = node("span", "GitHub hosted");
    hosted.className = styles.opsOrgLaneFallback;
    lanesWrap.append(hosted);
  } else if (group.laneFallback === "unavailable") {
    const unavail = node("span", "lanes —");
    unavail.className = styles.opsOrgLaneFallback;
    unavail.title = "Signal dispatcher capacity unavailable";
    lanesWrap.append(unavail);
  }
  return lanesWrap;
}

export function renderOrgSummary(group: OrgGroupView, filtered: boolean): HTMLElement {
  const summary = node("summary");
  summary.className = styles.opsOrgSummary;
  summary.dataset["groupKey"] = group.key;

  const identity = node("span");
  identity.className = styles.opsOrgIdentity;
  const chevron = node("span");
  chevron.className = styles.opsHostChevron;
  chevron.setAttribute("aria-hidden", "true");
  const orgName = node("strong", group.org);
  orgName.className = styles.opsOrgName;
  identity.append(chevron, orgName, ...renderOrgCountPills(group, filtered));

  const lanesWrap = renderOrgLanes(group);

  const signals = node("span");
  signals.className = styles.opsOrgSignals;
  if (group.health !== null) {
    const healthEl = node("span", group.health.text);
    const severityClass =
      group.health.kind === "slow" && group.health.severe
        ? styles.opsHealthSevere
        : ORG_HEALTH_CLASS[group.health.kind];
    healthEl.className = `${styles.opsOrgHealth} ${severityClass}`;
    signals.append(healthEl);
  }
  if (group.metricText !== null) {
    const metric = node("span", group.metricText);
    metric.className = styles.opsOrgMetric;
    signals.append(metric);
  }
  if (group.etaSummaryText !== null) {
    const etaEl = node("span", group.etaSummaryText);
    etaEl.className =
      group.etaSummaryText === "past p95"
        ? `${styles.opsRuntimeEta} ${styles.opsEtaOverdue}`
        : styles.opsRuntimeEta;
    signals.append(etaEl);
  }

  summary.append(identity, lanesWrap, signals);
  return summary;
}
