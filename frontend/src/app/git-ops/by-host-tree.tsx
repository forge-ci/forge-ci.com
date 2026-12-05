// Git Ops "By host": host > organization > repository > job.
//
// Every level is keyed (host, org, repo, job key), so a refresh updates rows in
// place: focus stays on the toggle you used and row animations keep their node.
import { Fragment, useReducer, type ReactElement } from "react";

import { ENHANCED_COLUMNS } from "../../git-ops-rows";
import type { HostOrgSubgroupView } from "../../git-ops-view";
import styles from "../../git-ops.module.css";
import { HostSummary } from "./host-summary";
import {
  groupRowsByRepo,
  type ByHostTreeProps,
  type HostGroupModel,
  type TreeDisclosure,
} from "./model";
import { CountPill, JobRow, OrgLane, SubheadRow } from "./scope-rows";

const HEADERS = ["Job", "Runner", "Progress", "Runtime", "Actions"] as const;

interface ScopeProps {
  readonly host: HostGroupModel;
  readonly disclosure: TreeDisclosure;
  readonly completed: ReadonlyMap<string, string>;
  /** Re-read the disclosure after a toggle. */
  readonly onChange: () => void;
}

function OrgScope(props: ScopeProps & { readonly group: HostOrgSubgroupView }): ReactElement {
  const { host, group, disclosure, completed, onChange } = props;
  const org = group.org.toLowerCase();
  const orgId = `${host.contentId}:org:${encodeURIComponent(org)}`;
  const orgOpen = disclosure.isScopeOpen(host.host, org);
  const repos = groupRowsByRepo(group.rows).map((entry) => {
    const id = `${orgId}:repo:${encodeURIComponent(entry.repo)}`;
    return {
      ...entry,
      id,
      scope: `${org}/${entry.repo}`,
      jobIds: entry.rows.map((row) => `${id}:job:${encodeURIComponent(row.key)}`),
    };
  });
  const toggle = (scope: string, open: boolean): void => {
    disclosure.setScopeOpen(host.host, scope, open);
    onChange();
  };
  return (
    <>
      <SubheadRow
        level="org"
        groupKey={orgId}
        label={group.org}
        open={orgOpen}
        hidden={false}
        controls={repos.flatMap((repo) => [repo.id, ...repo.jobIds])}
        data={{ "data-host-org": org }}
        onToggle={(open) => {
          toggle(org, open);
        }}
      >
        <CountPill count={group.rows.length} />
        {group.laneLabel !== null && (
          <OrgLane label={group.laneLabel} tooltip={group.laneTooltip} />
        )}
      </SubheadRow>
      {repos.map((repo) => {
        const repoOpen = disclosure.isScopeOpen(host.host, repo.scope);
        return (
          <Fragment key={repo.repo}>
            <SubheadRow
              level="repo"
              id={repo.id}
              groupKey={repo.id}
              label={repo.label}
              open={repoOpen}
              hidden={!orgOpen}
              controls={repo.jobIds}
              data={{ "data-parent-org": org, "data-host-repo": repo.repo }}
              onToggle={(open) => {
                toggle(repo.scope, open);
              }}
            >
              <CountPill count={repo.rows.length} />
            </SubheadRow>
            {repo.rows.map((row, index) => (
              <JobRow
                key={row.key}
                id={repo.jobIds[index] ?? row.key}
                row={row}
                org={org}
                repo={repo.repo}
                hidden={!(orgOpen && repoOpen)}
                conclusion={completed.get(row.key)}
              />
            ))}
          </Fragment>
        );
      })}
    </>
  );
}

function ScopeTable(props: ScopeProps & { readonly open: boolean }): ReactElement {
  const { host } = props;
  return (
    <div className="ops-scroll" id={host.contentId} hidden={!props.open}>
      <table className={styles.opsJobsTable} role="table">
        <colgroup>
          {ENHANCED_COLUMNS.map((column) => (
            <col key={column.key} className={column.className} />
          ))}
        </colgroup>
        <thead role="rowgroup">
          <tr role="row">
            {HEADERS.map((label, index) => (
              <th
                key={label}
                scope="col"
                role="columnheader"
                className={ENHANCED_COLUMNS[index]?.className}
                data-col={ENHANCED_COLUMNS[index]?.key}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {host.orgs.map((group) => (
            <OrgScope key={group.org.toLowerCase()} {...props} group={group} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ByHostTree(props: ByHostTreeProps): ReactElement {
  // Open state lives in the disclosure, outside React; a toggle bumps this to re-read it.
  const [, reread] = useReducer((count: number) => count + 1, 0);
  const { disclosure, completed } = props;
  return (
    <>
      {props.hosts.map((host) => {
        const open = disclosure.isHostOpen(host.host);
        return (
          <div key={host.host} className={styles.opsHostGroup}>
            <HostSummary
              view={host.summary}
              filtered={host.filtered}
              open={open}
              contentId={host.contentId}
              onToggle={(next) => {
                disclosure.setHostOpen(host.host, next);
                reread();
              }}
            />
            <ScopeTable
              host={host}
              open={open}
              disclosure={disclosure}
              completed={completed}
              onChange={reread}
            />
          </div>
        );
      })}
    </>
  );
}
