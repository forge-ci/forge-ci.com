import { renderOrgLanePill, renderStepProgressBar } from "./git-ops-chips";
import { node, table, type TableColumnSpec } from "./git-ops-dom";
import type { EnhancedJobRowView, OrgGroupView, RuntimeMetricView } from "./git-ops-view";

export const ENHANCED_COLUMNS: readonly TableColumnSpec[] = [
  { key: "job", className: "ops-col-job" },
  { key: "runner", className: "ops-col-runner" },
  { key: "step", className: "ops-col-step" },
  { key: "runtime", className: "ops-col-runtime" },
  { key: "links", className: "ops-col-links" },
];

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

export function renderRuntimeMetricCell(view: RuntimeMetricView, isQueued: boolean): HTMLElement {
  const container = node("div");
  container.className = `ops-runtime ops-runtime-${view.band}`;
  container.title = view.tooltip;

  const mainRow = node("div");
  mainRow.className = "ops-runtime-main";
  const elapsed = node("span", isQueued ? `${view.primaryText} waiting` : view.primaryText);
  elapsed.className = "ops-runtime-value";
  mainRow.append(elapsed);

  if (!isQueued && view.scaleMaxS !== null && view.fillPct !== null && view.p50Pct !== null) {
    const track = node("span");
    track.className = "ops-runtime-track";
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", view.ariaLabel);

    if (view.p95Pct !== null) {
      const p95Band = node("span");
      p95Band.className = "ops-runtime-p95-band";
      p95Band.style.left = `${String(view.p50Pct)}%`;
      p95Band.style.width = `${String(Math.max(0, view.p95Pct - view.p50Pct))}%`;
      track.append(p95Band);
    }

    const fill = node("span");
    fill.className = "ops-runtime-fill";
    fill.style.width = `${String(view.fillPct)}%`;
    track.append(fill);

    const p50Marker = node("span");
    p50Marker.className = "ops-runtime-marker ops-marker-p50 ops-baseline";
    p50Marker.style.left = `${String(view.p50Pct)}%`;
    track.append(p50Marker);

    if (view.p95Pct !== null) {
      const p95Marker = node("span");
      p95Marker.className = "ops-runtime-marker ops-marker-p95";
      p95Marker.style.left = `${String(view.p95Pct)}%`;
      track.append(p95Marker);
    }

    mainRow.append(track);
  }

  if (!isQueued && view.statusTag !== null) {
    const tag = node("span", view.statusTag);
    tag.className = "ops-runtime-tag";
    mainRow.append(tag);
  }

  container.append(mainRow);

  if (view.baselineText !== null || view.eta !== null) {
    const meta = node("span");
    meta.className = "ops-runtime-meta";
    if (view.baselineText !== null) {
      meta.append(view.baselineText);
    }
    if (view.eta !== null) {
      if (view.baselineText !== null) meta.append(" · ");
      const etaEl = node("span", view.eta.text);
      etaEl.className = `ops-runtime-eta ops-eta-${view.eta.tone}`;
      etaEl.title = view.eta.tooltip;
      meta.append(etaEl);
    }
    container.append(meta);
  }

  return container;
}

function renderJobCell(row: EnhancedJobRowView): HTMLElement {
  const cell = node("div");
  cell.className = "ops-job-cell";

  const primary = node("div");
  primary.className = "ops-job-primary";
  const repoBadge = node("span", row.repoDisplay);
  repoBadge.className = "ops-repo-pill";
  repoBadge.title = row.repoFull;
  primary.append(repoBadge);

  const titleWrap = node("span");
  titleWrap.className = "ops-job-title ops-clamp-2";
  const fullTitle =
    row.workflowPrefix !== null ? `${row.workflowPrefix} › ${row.jobName}` : row.jobName;
  titleWrap.title = fullTitle;
  if (row.workflowPrefix !== null) {
    const wf = node("span", `${row.workflowPrefix} › `);
    wf.className = "ops-job-workflow";
    titleWrap.append(wf);
  }
  const jobStrong = node("strong", row.jobName);
  titleWrap.append(jobStrong);
  primary.append(titleWrap);

  if (row.stale) {
    const staleTag = node("span", "stale");
    staleTag.className = "ops-lane-tag ops-lane-queued";
    primary.append(staleTag);
  }

  const secondary = node("div");
  secondary.className = "ops-job-secondary";
  const dot = node("span");
  dot.className = `ops-status-dot ops-dot-${row.tone}`;
  dot.setAttribute("aria-hidden", "true");
  secondary.append(dot);

  if (row.prNumber !== null) {
    secondary.append(
      externalLink(
        row.refLabel,
        `https://github.com/${row.repoFull}/pull/${String(row.prNumber)}`,
        `${row.refLabel} in ${row.repoFull}`,
        "ops-ref-pill ops-ref-pr",
      ),
    );
  } else {
    const refPill = node("span", row.refLabel);
    refPill.className = `ops-ref-pill ops-ref-${row.refKind}`;
    refPill.title = row.refLabel;
    secondary.append(refPill);
  }

  if (row.shortSha !== null) {
    const sha = node("code", row.shortSha);
    sha.className = "ops-job-sha";
    if (row.fullSha !== null) sha.title = row.fullSha;
    secondary.append(sha);
  }

  if (row.actor !== null) {
    const actor = node("span", row.actor);
    actor.className = "ops-job-actor";
    secondary.append(actor);
  }

  cell.append(primary, secondary);
  return cell;
}

function renderRunnerCell(row: EnhancedJobRowView): HTMLElement {
  const cell = node("div");
  cell.className = "ops-runner-cell";

  const primary = node("div");
  primary.className = "ops-runner-primary";
  if (row.state === "finished") {
    const label = row.conclusion ?? "finished";
    const pill = node("span", label.replaceAll("_", " "));
    pill.className = `ops-conclusion-pill ops-conclusion-${row.tone}`;
    primary.append(pill);
  } else if (row.placement.kind === "queued") {
    const queuedPill = node("span", "Queued");
    queuedPill.className = "ops-runner-pill ops-runner-queued";
    primary.append(queuedPill);
    for (const label of row.placement.visibleLabels) {
      const tag = node("span", label);
      tag.className = "ops-label-chip";
      primary.append(tag);
    }
    if (row.placement.overflowCount > 0) {
      const more = node("span", `+${String(row.placement.overflowCount)}`);
      more.className = "ops-label-chip";
      more.title = row.placement.allLabelsTooltip;
      primary.append(more);
    }
  } else if (row.placement.kind === "dell") {
    const pill = node("span");
    pill.className = "ops-runner-pill ops-runner-dell";
    pill.title = `${row.placement.host} · ${row.placement.slot}`;
    const text = row.placement.showHost
      ? `${row.placement.shortHost} · ${row.placement.slot}`
      : row.placement.slot;
    pill.append(node("code", text));
    primary.append(pill);
  } else {
    const pill = node("span", row.placement.label);
    pill.className = "ops-runner-pill ops-runner-hosted";
    primary.append(pill);
  }
  cell.append(primary);

  if (row.notableWait !== null) {
    const wait = node("span", row.notableWait.text);
    wait.className = row.notableWait.warn ? "ops-wait-meta ops-wait-warn" : "ops-wait-meta";
    cell.append(wait);
  } else if (row.completedAgeText !== null) {
    const age = node("span", row.completedAgeText);
    age.className = "ops-wait-meta";
    cell.append(age);
  }

  return cell;
}

function renderActionsCell(row: EnhancedJobRowView): HTMLElement {
  const wrap = node("span");
  wrap.className = "ops-links";
  wrap.append(
    externalLink(
      "Run ↗",
      row.runUrl,
      `Run ↗ for ${row.repoFull} ${row.jobName}`,
      "ops-action-pill",
    ),
    externalLink(
      "Logs ↗",
      row.logsUrl,
      `Logs ↗ for ${row.repoFull} ${row.jobName}`,
      "ops-action-pill",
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
    { className: "ops-jobs-table", explicitAriaRoles: true },
  );
  for (const [index, tr] of rendered.querySelectorAll("tbody tr").entries()) {
    const row = rows[index];
    if (row === undefined) continue;
    tr.className = `ops-job-row ops-row-${row.tone}`;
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
    runningPill.className = "ops-host-count";
    pills.push(runningPill);
  }
  if (group.queuedCount > 0) {
    const queuedPill = node("span", `${String(group.queuedCount)} queued`);
    queuedPill.className = "ops-org-count-queued";
    pills.push(queuedPill);
  }
  if (group.runningCount === 0 && group.queuedCount === 0) {
    if (group.failedCount > 0) {
      const failedPill = node("span", `${String(group.failedCount)} failed`);
      failedPill.className = "ops-org-count-failed";
      pills.push(failedPill);
    }
    if (group.finishedCount > 0) {
      const finPill = node("span", `${String(group.finishedCount)} finished`);
      finPill.className = "ops-host-count";
      pills.push(finPill);
    }
  }
  return pills;
}

function renderOrgLanes(group: OrgGroupView): HTMLElement {
  const lanesWrap = node("span");
  lanesWrap.className = "ops-org-lanes";
  if (group.lanes.length > 0) {
    lanesWrap.append(...group.lanes.map(renderOrgLanePill));
  } else if (group.laneFallback === "hosted") {
    const hosted = node("span", "GitHub hosted");
    hosted.className = "ops-org-lane-fallback";
    lanesWrap.append(hosted);
  } else if (group.laneFallback === "unavailable") {
    const unavail = node("span", "lanes —");
    unavail.className = "ops-org-lane-fallback";
    unavail.title = "Signal dispatcher capacity unavailable";
    lanesWrap.append(unavail);
  }
  return lanesWrap;
}

export function renderOrgSummary(group: OrgGroupView, filtered: boolean): HTMLElement {
  const summary = node("summary");
  summary.className = "ops-org-summary";
  summary.dataset["groupKey"] = group.key;

  const identity = node("span");
  identity.className = "ops-org-identity";
  const chevron = node("span");
  chevron.className = "ops-host-chevron";
  chevron.setAttribute("aria-hidden", "true");
  const orgName = node("strong", group.org);
  orgName.className = "ops-org-name";
  identity.append(chevron, orgName, ...renderOrgCountPills(group, filtered));

  const lanesWrap = renderOrgLanes(group);

  const signals = node("span");
  signals.className = "ops-org-signals";
  if (group.health !== null) {
    const healthEl = node("span", group.health.text);
    const severityClass =
      group.health.kind === "slow" && group.health.severe
        ? "ops-health-severe"
        : `ops-health-${group.health.kind}`;
    healthEl.className = `ops-org-health ${severityClass}`;
    signals.append(healthEl);
  }
  if (group.metricText !== null) {
    const metric = node("span", group.metricText);
    metric.className = "ops-org-metric";
    signals.append(metric);
  }
  if (group.etaSummaryText !== null) {
    const etaEl = node("span", group.etaSummaryText);
    etaEl.className =
      group.etaSummaryText === "past p95" ? "ops-runtime-eta ops-eta-overdue" : "ops-runtime-eta";
    signals.append(etaEl);
  }

  summary.append(identity, lanesWrap, signals);
  return summary;
}
