// By-host job table with nested, collapsible scopes: org -> repo -> jobs.
//
// The live dashboard patches the DOM in place (morph) and keeps the first
// listener attached to a reused node, so toggle handlers never capture row
// nodes; they read aria-expanded from the DOM and recompute visibility.
import { node, table } from "../git-ops-dom";
import { ENHANCED_COLUMNS, ROW_TONE_CLASS, renderJobRowCells } from "../git-ops-rows";
import styles from "../git-ops.module.css";
import type { EnhancedJobRowView, HostOrgSubgroupView } from "./view-types";

/** Scope ids are `org` for an org sub-group and `org/repo` for a repo inside it. */
export interface ScopeToggle {
  readonly isOpen: (scope: string) => boolean;
  readonly onToggle: (scope: string, open: boolean) => void;
}

const EXPANDED = "aria-expanded";

function toggleButton(label: string, action: string, open: boolean): HTMLButtonElement {
  const button = node("button");
  button.type = "button";
  button.className = styles.opsOrgSubheadToggle;
  button.dataset["opsAction"] = action;
  button.setAttribute(EXPANDED, String(open));
  const caret = node("span", "\u25b8");
  caret.className = styles.opsOrgSubheadCaret;
  caret.setAttribute("aria-hidden", "true");
  const name = node("strong", label);
  name.className = styles.opsOrgSubheadName;
  button.append(caret, name);
  return button;
}

function subheadRow(extraClass: string, button: HTMLButtonElement): HTMLTableRowElement {
  const tr = node("tr");
  tr.className = `${styles.opsOrgSubhead} ${extraClass}`;
  tr.setAttribute("role", "row");
  const td = node("td");
  td.colSpan = ENHANCED_COLUMNS.length;
  td.setAttribute("role", "cell");
  td.append(button);
  tr.append(td);
  return tr;
}

function countPill(n: number): HTMLElement {
  const count = node("span", `${String(n)} running`);
  count.className = styles.opsHostCount;
  return count;
}

/** Recompute visibility of every row under the org sub-head `orgRow`. */
function syncOrgScope(orgRow: Element): void {
  const orgOpen = orgRow.querySelector("button")?.getAttribute(EXPANDED) === "true";
  let repoOpen = false;
  let sibling = orgRow.nextElementSibling;
  while (sibling instanceof HTMLTableRowElement && sibling.dataset["parentOrg"] !== undefined) {
    if (sibling.dataset["hostRepo"] !== undefined) {
      sibling.hidden = !orgOpen;
      repoOpen = sibling.querySelector("button")?.getAttribute(EXPANDED) === "true";
    } else {
      sibling.hidden = !(orgOpen && repoOpen);
    }
    sibling = sibling.nextElementSibling;
  }
}

function onScopeClick(event: MouseEvent, scope: string, toggle: ScopeToggle | undefined): void {
  const button = event.currentTarget;
  if (!(button instanceof HTMLElement)) return;
  const next = button.getAttribute(EXPANDED) !== "true";
  button.setAttribute(EXPANDED, String(next));
  let row = button.closest("tr");
  while (row !== null && row.dataset["hostOrg"] === undefined) {
    const prev = row.previousElementSibling;
    row = prev instanceof HTMLTableRowElement ? prev : null;
  }
  if (row !== null) syncOrgScope(row);
  toggle?.onToggle(scope, next);
}

function jobRow(row: EnhancedJobRowView, org: string, repo: string): HTMLTableRowElement {
  const tr = node("tr");
  tr.setAttribute("role", "row");
  tr.className = `${styles.opsJobRow} ${styles.opsJobRowIndented} ${ROW_TONE_CLASS[row.tone]}`;
  tr.dataset["parentOrg"] = org;
  tr.dataset["parentRepo"] = repo;
  if (row.state === "running") tr.setAttribute("data-running-job", row.key);
  renderJobRowCells(row).forEach((cellEl, idx) => {
    const td = node("td");
    td.setAttribute("role", "cell");
    const colKey = ENHANCED_COLUMNS[idx]?.key;
    if (colKey !== undefined) td.dataset["col"] = colKey;
    td.append(cellEl);
    tr.append(td);
  });
  return tr;
}

function groupByRepo(
  rows: readonly EnhancedJobRowView[],
): Map<string, { label: string; rows: EnhancedJobRowView[] }> {
  const repos = new Map<string, { label: string; rows: EnhancedJobRowView[] }>();
  for (const row of rows) {
    const name = (row.repoFull.split("/")[1] ?? row.repoFull).toLowerCase();
    const entry = repos.get(name) ?? { label: row.repoDisplay, rows: [] };
    entry.rows.push(row);
    repos.set(name, entry);
  }
  return repos;
}

function appendOrgScope(
  tbody: HTMLElement,
  group: HostOrgSubgroupView,
  hostId: string,
  toggle: ScopeToggle | undefined,
): void {
  const org = group.org.toLowerCase();
  const orgId = `${hostId}:org:${encodeURIComponent(org)}`;
  const orgOpen = toggle === undefined || toggle.isOpen(org);
  const orgButton = toggleButton(group.org, "org-subgroup-toggle", orgOpen);
  orgButton.addEventListener("click", (event) => {
    onScopeClick(event, org, toggle);
  });
  orgButton.dataset["groupKey"] = orgId;
  orgButton.append(countPill(group.rows.length));
  if (group.laneLabel !== null) {
    const lane = node("span", group.laneLabel);
    lane.className = styles.opsOrgSubheadLane;
    if (group.laneTooltip !== null) lane.title = group.laneTooltip;
    orgButton.append(lane);
  }
  const orgRow = subheadRow("", orgButton);
  orgRow.dataset["hostOrg"] = org;
  tbody.append(orgRow);
  const orgControls: string[] = [];
  for (const [repo, entry] of groupByRepo(group.rows)) {
    const scope = `${org}/${repo}`;
    const repoOpen = toggle === undefined || toggle.isOpen(scope);
    const repoButton = toggleButton(entry.label, "repo-subgroup-toggle", repoOpen);
    repoButton.addEventListener("click", (event) => {
      onScopeClick(event, scope, toggle);
    });
    const repoId = `${orgId}:repo:${encodeURIComponent(repo)}`;
    repoButton.dataset["groupKey"] = repoId;
    repoButton.append(countPill(entry.rows.length));
    const repoRow = subheadRow(styles.opsRepoSubhead, repoButton);
    repoRow.id = repoId;
    repoRow.dataset["parentOrg"] = org;
    repoRow.dataset["hostRepo"] = repo;
    tbody.append(repoRow);
    const jobIds = entry.rows.map((row) => {
      const tr = jobRow(row, org, repo);
      tr.id = `${repoId}:job:${encodeURIComponent(row.key)}`;
      tbody.append(tr);
      return tr.id;
    });
    repoButton.setAttribute("aria-controls", jobIds.join(" "));
    orgControls.push(repoId, ...jobIds);
  }
  orgButton.setAttribute("aria-controls", orgControls.join(" "));
  syncOrgScope(orgRow);
}

export function renderHostScopedJobsTable(
  groups: readonly HostOrgSubgroupView[],
  hostId: string,
  toggle?: ScopeToggle,
): HTMLElement {
  const rendered = table(
    ["Job", "Runner", "Progress", "Runtime", "Actions"],
    [],
    ENHANCED_COLUMNS,
    { className: styles.opsJobsTable, explicitAriaRoles: true },
  );
  const tbody = rendered.querySelector("tbody");
  if (tbody !== null) for (const group of groups) appendOrgScope(tbody, group, hostId, toggle);
  return rendered;
}
