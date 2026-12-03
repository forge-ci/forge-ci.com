import { duration } from "../format";
import { buildEnhancedJobRowView } from "./view-groups";
import {
  MAX_HEARTBEAT_AGE_S,
  type HostLaneInput,
  type HostOrgSubgroupView,
  type JobViewInput,
} from "./view-types";

export function buildHostOrgSubgroups(
  host: string,
  jobs: readonly JobViewInput[],
  allHosts: readonly HostLaneInput[],
  nowS: number,
): readonly HostOrgSubgroupView[] {
  const byOrg = new Map<string, { org: string; jobs: JobViewInput[] }>();
  for (const job of jobs) {
    const orgName = job.repo.split("/")[0] ?? job.repo;
    const key = orgName.toLowerCase();
    const bucket = byOrg.get(key) ?? { org: orgName, jobs: [] };
    bucket.jobs.push(job);
    byOrg.set(key, bucket);
  }
  const subgroups: HostOrgSubgroupView[] = [...byOrg.values()].map(({ org, jobs: orgJobs }) => {
    const sorted = [...orgJobs].sort((a, b) => (b.runtime_s ?? 0) - (a.runtime_s ?? 0));
    const lane = allHosts.find(
      (entry) =>
        entry.host === host &&
        entry.lane.toLowerCase() === org.toLowerCase() &&
        entry.age_s <= MAX_HEARTBEAT_AGE_S,
    );
    const laneLabel = lane !== undefined ? `${String(lane.busy)}/${String(lane.max)} slots` : null;
    const laneTooltip =
      lane !== undefined
        ? `${host} (${lane.lane} lane): ${String(lane.busy)}/${String(lane.max)} slots busy · heartbeat ${duration(lane.age_s)}`
        : null;
    const rows = sorted.map((job) => {
      const view = buildEnhancedJobRowView(job, { groupMode: "host", nowS });
      const repoShort = job.repo.split("/")[1] ?? job.repo;
      return { ...view, repoDisplay: repoShort };
    });
    return { org, host, laneLabel, laneTooltip, rows };
  });
  return subgroups.sort(
    (a, b) =>
      b.rows.length - a.rows.length || a.org.toLowerCase().localeCompare(b.org.toLowerCase()),
  );
}
