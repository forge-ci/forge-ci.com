import type { HostGroupSummaryView, HostOrgSubgroupView } from "../../git-ops-view";

/** One host in the By-host tree: its header and the org > repo > job rows under it. */
export interface HostGroupModel {
  readonly host: string;
  /** DOM id of the collapsible content; child ids are derived from it. */
  readonly contentId: string;
  readonly summary: HostGroupSummaryView;
  /** A filter is active, so counts read "shown" instead of "running". */
  readonly filtered: boolean;
  readonly orgs: readonly HostOrgSubgroupView[];
}

/**
 * Which groups are open. The answers live outside React because the toolbar's
 * "Expand all" and the feed's pruning change them too. A scope is `org` or
 * `org/repo`, lower-cased.
 */
export interface TreeDisclosure {
  readonly isHostOpen: (host: string) => boolean;
  readonly setHostOpen: (host: string, open: boolean) => void;
  readonly isScopeOpen: (host: string, scope: string) => boolean;
  readonly setScopeOpen: (host: string, scope: string, open: boolean) => void;
}

export interface ByHostTreeProps {
  readonly hosts: readonly HostGroupModel[];
  readonly disclosure: TreeDisclosure;
  /** Job key to conclusion for rows that just finished and are about to leave. */
  readonly completed: ReadonlyMap<string, string>;
}

export interface RepoScope {
  /** Lower-cased repository name without the org. */
  readonly repo: string;
  readonly label: string;
  readonly rows: HostOrgSubgroupView["rows"];
}

/** Split an org's rows by repository, keeping the incoming row order. */
export function groupRowsByRepo(rows: HostOrgSubgroupView["rows"]): RepoScope[] {
  const repos = new Map<string, { label: string; rows: HostOrgSubgroupView["rows"][number][] }>();
  for (const row of rows) {
    const repo = (row.repoFull.split("/")[1] ?? row.repoFull).toLowerCase();
    const entry = repos.get(repo) ?? { label: row.repoDisplay, rows: [] };
    entry.rows.push(row);
    repos.set(repo, entry);
  }
  return [...repos].map(([repo, entry]) => ({ repo, label: entry.label, rows: entry.rows }));
}

/** Every job key in the tree. */
export function jobKeys(hosts: readonly HostGroupModel[]): Set<string> {
  const keys = new Set<string>();
  for (const host of hosts) {
    for (const org of host.orgs) {
      for (const row of org.rows) keys.add(row.key);
    }
  }
  return keys;
}
