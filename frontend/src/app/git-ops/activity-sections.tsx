// The sections of the Jobs activity view: queue, running by host, by org, finished.
import type { ReactElement } from "react";

import {
  buildEnhancedJobRowView,
  buildHostGroupSummaryView,
  buildHostOrgSubgroups,
  buildOrgGroupViews,
  parseJobLocation,
  type GroupingMode,
  type HostLaneInput,
  type JobViewInput,
} from "../../git-ops-view";
import { orgKey, scopeKey } from "../../git-ops/org-key";
import { ByHostTree } from "./by-host-tree";
import type { ActivityDisclosure } from "./disclosure";
import { FlatJobsTable } from "./jobs-table";
import type { HostGroupModel } from "./model";
import { OrgGroup } from "./org-group";
import { styles } from "./styles";
import { Toolbar } from "./toolbar";

export interface SectionProps {
  readonly jobs: readonly JobViewInput[];
  readonly lanes: readonly HostLaneInput[];
  readonly nowS: number;
  readonly statusFilter: string;
  readonly hasActiveQuery: boolean;
  readonly disclosure: ActivityDisclosure;
  readonly completed: ReadonlyMap<string, string>;
  readonly onSetGroupMode: (mode: GroupingMode) => void;
  /** Re-read the disclosure after it changed. */
  readonly onChange: () => void;
}

const QUEUE_PREVIEW = 3;

export function QueueSection(props: SectionProps): ReactElement {
  const { disclosure, statusFilter } = props;
  const queued = props.jobs
    .filter((job) => job.state === "queued")
    .sort((a, b) => (b.waited_s ?? 0) - (a.waited_s ?? 0));
  const title = `Queued (${String(queued.length)})`;
  const onlyQueue = statusFilter === "queued";
  const expanded = disclosure.showQueue() || onlyQueue;
  const rows = (expanded ? queued : queued.slice(0, QUEUE_PREVIEW)).map((job) =>
    buildEnhancedJobRowView(job, { groupMode: "host", nowS: props.nowS }),
  );
  return (
    <section>
      {onlyQueue ? (
        <Toolbar
          title={title}
          mode={disclosure.groupMode()}
          onSetGroupMode={props.onSetGroupMode}
          bulk={null}
          showLegend={false}
        />
      ) : (
        <h3 className={styles.h3}>{title}</h3>
      )}
      {queued.length === 0 ? (
        <p className={styles.paragraph}>No jobs queued.</p>
      ) : (
        <FlatJobsTable rows={rows} completed={props.completed} />
      )}
      {queued.length > QUEUE_PREVIEW && !onlyQueue && (
        <button
          type="button"
          className={styles.control}
          data-ops-action="queue-toggle"
          onClick={() => {
            disclosure.toggleQueue();
            props.onChange();
          }}
        >
          {disclosure.showQueue()
            ? "Show first 3"
            : `Show ${String(queued.length - QUEUE_PREVIEW)} more queued jobs`}
        </button>
      )}
    </section>
  );
}

/** Dell hosts first, then the rest by name. */
function groupByHost(running: readonly JobViewInput[]): Map<string, JobViewInput[]> {
  const groups = new Map<string, JobViewInput[]>();
  for (const job of running) {
    const { host } = parseJobLocation(job);
    const list = groups.get(host) ?? [];
    list.push(job);
    groups.set(host, list);
  }
  const order = [...groups.keys()].sort(
    (a, b) => Number(b.startsWith("dell-")) - Number(a.startsWith("dell-")) || a.localeCompare(b),
  );
  return new Map(order.map((host) => [host, groups.get(host) ?? []]));
}

function scopeKeys(host: HostGroupModel): string[] {
  return host.orgs.flatMap((group) => [
    orgKey(host.host, group.org),
    ...[...new Set(group.rows.map((row) => row.repoFull.split("/")[1] ?? row.repoFull))].map(
      (repo) => scopeKey(host.host, `${group.org}/${repo}`),
    ),
  ]);
}

export function RunningByHostSection(props: SectionProps): ReactElement {
  const { disclosure, lanes, onChange } = props;
  const running = props.jobs.filter((job) => job.state === "running");
  const hosts: HostGroupModel[] = [...groupByHost(running)].map(([host, jobs]) => ({
    host,
    contentId: `gitops-host-${encodeURIComponent(host)}`,
    summary: buildHostGroupSummaryView(host, jobs.length, lanes),
    filtered: props.hasActiveQuery,
    orgs: buildHostOrgSubgroups(host, jobs, lanes, props.nowS),
  }));
  // Dell hosts start open; other hosts and every org and repo start closed.
  const hostOpen = (host: string): boolean =>
    disclosure.opened(`host:${host}`) ||
    (host.startsWith("dell-") && !disclosure.collapsed(`host:${host}`));
  const scopes = hosts.flatMap(scopeKeys);
  const hostKeys = hosts.map((host) => `host:${host.host}`);
  const allOpen =
    hosts.length > 0 &&
    hosts.every((host) => hostOpen(host.host)) &&
    scopes.every((key) => disclosure.opened(key));
  return (
    <section>
      <Toolbar
        title={`Running (${String(running.length)})`}
        mode={disclosure.groupMode()}
        onSetGroupMode={props.onSetGroupMode}
        bulk={
          hostKeys.length + scopes.length > 1
            ? {
                allOpen,
                onSetAll: (open): void => {
                  for (const key of [...hostKeys, ...scopes]) disclosure.setOpen(key, open);
                  onChange();
                },
              }
            : null
        }
        showLegend={running.length > 0 && hosts.some((host) => hostOpen(host.host))}
      />
      {running.length === 0 ? (
        <p className={styles.paragraph}>No jobs running.</p>
      ) : (
        <ByHostTree
          hosts={hosts}
          completed={props.completed}
          disclosure={{
            isHostOpen: hostOpen,
            setHostOpen: (host, open): void => {
              disclosure.setOpen(`host:${host}`, open);
              onChange();
            },
            isScopeOpen: (host, scope) => disclosure.opened(scopeKey(host, scope)),
            setScopeOpen: (host, scope, open): void => {
              disclosure.setOpen(scopeKey(host, scope), open);
              onChange();
            },
          }}
        />
      )}
    </section>
  );
}

const ORG_TITLES: Readonly<Record<string, string>> = {
  failed: "Failed in the past hour",
  finished: "Recently finished (15m succeeded · 1h failed)",
  queued: "Queued",
  running: "Running",
  over_typical: "Over typical",
};

const ORG_EMPTY: Readonly<Record<string, string>> = {
  queued: "No jobs queued.",
  running: "No jobs running.",
};

const NARROWING_FILTERS = new Set(["over_typical", "failed", "queued"]);

export function ByOrgSection(props: SectionProps): ReactElement {
  const { disclosure, statusFilter, onChange } = props;
  const groups = buildOrgGroupViews(props.jobs, props.lanes, props.nowS);
  // A single org, or a narrowed list, opens by default; several orgs start collapsed.
  const defaultOpen =
    groups.length <= 1 || props.hasActiveQuery || NARROWING_FILTERS.has(statusFilter);
  const isOpen = (key: string): boolean =>
    disclosure.opened(key) || (defaultOpen && !disclosure.collapsed(key));
  const showLegend =
    statusFilter !== "queued" &&
    groups.some((group) => isOpen(group.key) && group.rows.some((row) => row.state !== "queued"));
  return (
    <section>
      <Toolbar
        title={`${ORG_TITLES[statusFilter] ?? "Active"} (${String(props.jobs.length)})`}
        mode={disclosure.groupMode()}
        onSetGroupMode={props.onSetGroupMode}
        bulk={
          groups.length > 1
            ? {
                allOpen: groups.every((group) => isOpen(group.key)),
                onSetAll: (open): void => {
                  for (const group of groups) disclosure.setOpen(group.key, open);
                  onChange();
                },
              }
            : null
        }
        showLegend={showLegend}
      />
      {groups.length === 0 && (
        <p className={styles.paragraph}>{ORG_EMPTY[statusFilter] ?? "No active jobs."}</p>
      )}
      {groups.map((group) => (
        <OrgGroup
          key={group.key}
          group={group}
          filtered={props.hasActiveQuery}
          open={isOpen(group.key)}
          completed={props.completed}
          onToggle={(open) => {
            disclosure.setOpen(group.key, open);
            onChange();
          }}
        />
      ))}
    </section>
  );
}

/** Finished and failed jobs as one flat list, newest first. */
export function FinishedList(props: SectionProps): ReactElement {
  const rows = [...props.jobs]
    .sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0))
    .map((job) => buildEnhancedJobRowView(job, { groupMode: "host", nowS: props.nowS }));
  return (
    <>
      <Toolbar
        title={ORG_TITLES[props.statusFilter] ?? ""}
        mode={props.disclosure.groupMode()}
        onSetGroupMode={props.onSetGroupMode}
        bulk={null}
        showLegend={rows.length > 0}
      />
      {rows.length === 0 ? (
        <p className={styles.paragraph}>No jobs found.</p>
      ) : (
        <FlatJobsTable rows={rows} completed={props.completed} />
      )}
    </>
  );
}
