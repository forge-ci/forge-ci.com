import * as v from "valibot";

import { readResponseJsonValidated } from "../api-validate";
import { parseUtcTimestampMs } from "../time";
import { memoryIncident, readMemoryHistory, type Incident, type Load } from "./memory-history";

interface Sample {
  job: number;
  run: number;
  attempt: number;
  time: number;
  mib: number;
  expected?: number;
  maximum?: number;
}

export interface Observation extends Sample {
  workflow: string;
  name: string;
}

export interface Profile {
  key: string;
  workflow: string;
  name: string;
  peaks: Observation[];
  p50: number;
  p95: number;
  max: number;
  incidents?: Incident[];
}

export function aggregateProfiles(observations: Observation[]): Profile[] {
  const groups = new Map<string, Map<number, Observation>>();
  for (const sample of observations) {
    if (!Number.isFinite(sample.mib) || sample.mib < 0 || !Number.isFinite(sample.time)) continue;
    const key = JSON.stringify([sample.workflow, sample.name]);
    const jobs = groups.get(key) ?? new Map<number, Observation>();
    const peak = jobs.get(sample.job);
    if (!peak || sample.mib > peak.mib) jobs.set(sample.job, sample);
    groups.set(key, jobs);
  }
  return [...groups]
    .map(([key, jobs]) => {
      const peaks = [...jobs.values()].sort((a, b) => a.time - b.time || a.job - b.job);
      const first = peaks[0];
      if (first === undefined) throw new Error("Memory profile has no sampled jobs.");
      const bySize = peaks.map((peak) => peak.mib).sort((a, b) => a - b);
      return {
        key,
        workflow: first.workflow,
        name: first.name,
        peaks,
        p50: bySize[Math.ceil(bySize.length * 0.5) - 1] ?? first.mib,
        p95: bySize[Math.ceil(bySize.length * 0.95) - 1] ?? first.mib,
        max: bySize.at(-1) ?? first.mib,
      };
    })
    .sort((a, b) => a.workflow.localeCompare(b.workflow) || a.name.localeCompare(b.name));
}

const JobSnapshotSchema = v.object({
  id: v.optional(v.number()),
  run_id: v.optional(v.number()),
  run_attempt: v.optional(v.number()),
  workflow_name: v.optional(v.nullable(v.string())),
  name: v.optional(v.nullable(v.string())),
  mem_expected_mib: v.optional(v.nullable(v.number())),
  mem_max_mib: v.optional(v.nullable(v.number())),
});

export async function loadProfiles(path: string[], load: Load): Promise<Profile[]> {
  const peaks = new Map<number, Sample>();
  const budgets = new Map<number, Pick<Sample, "expected" | "maximum">>();
  const incidents = new Map<number, Incident[]>();
  await readMemoryHistory(path[0], load, (event) => {
    if (event.repo !== path[1]) return;
    const { job_id: job, run_id: run, run_attempt: attempt } = event;
    if (typeof job !== "number" || typeof run !== "number" || typeof attempt !== "number") return;
    const incident = memoryIncident(event);
    if (incident) {
      const list = incidents.get(job) ?? [];
      list.push(incident);
      incidents.set(job, list);
    }
    const data = event.data;
    const isSample = event.kind === "node.mem.sample" || event.kind === "mem.sample";
    const budget = budgets.get(job) ?? {};
    const expected = isSample ? positive(data?.expected_mib) : undefined;
    const maximum =
      event.kind === "vm.booted" || event.kind === "node.vm.booted"
        ? positive(data?.mem_max_mib)
        : isSample
          ? positive((data?.limit_bytes ?? 0) / 1048576)
          : undefined;
    if (expected !== undefined) budget.expected = expected;
    if (maximum !== undefined) budget.maximum = maximum;
    if (expected !== undefined || maximum !== undefined) budgets.set(job, budget);
    if (!isSample) return;
    const time = parseUtcTimestampMs(event.ts);
    const mib = data?.current_mib ?? (data?.rss_bytes ?? NaN) / 1048576;
    if (!Number.isFinite(mib) || mib < 0 || time === null) return;
    if ((peaks.get(job)?.mib ?? -1) < mib) peaks.set(job, { job, run, attempt, time, mib });
  });
  const sources = new Map<number, { run: number; attempt: number }>(peaks);
  for (const [job, list] of incidents) {
    const event = list[0]?.event;
    if (
      !sources.has(job) &&
      typeof event?.run_id === "number" &&
      typeof event.run_attempt === "number"
    )
      sources.set(job, { run: event.run_id, attempt: event.run_attempt });
  }
  const jobs = [...sources];
  const incidentsByType = new Map<string, Incident[]>();
  const observations: Observation[] = [];
  for (let i = 0; i < jobs.length; i += 8) {
    await Promise.all(
      jobs.slice(i, i + 8).map(async ([id, source]) => {
        const jobResponse = await load(`/jobs/${String(id)}`);
        if (jobResponse.status === 404) return;
        if (!jobResponse.ok)
          throw new Error(`Signal job snapshot unavailable (HTTP ${String(jobResponse.status)}).`);
        const job = await readResponseJsonValidated(
          jobResponse,
          JobSnapshotSchema,
          `/jobs/${String(id)}`,
        );
        if (
          job.id === id &&
          job.run_id === source.run &&
          job.run_attempt === source.attempt &&
          typeof job.workflow_name === "string" &&
          job.workflow_name !== "" &&
          typeof job.name === "string" &&
          job.name !== ""
        ) {
          const key = JSON.stringify([job.workflow_name, job.name]);
          const matched = (incidents.get(id) ?? []).filter(
            ({ event }) => event.run_id === source.run && event.run_attempt === source.attempt,
          );
          if (matched.length) {
            const list = incidentsByType.get(key) ?? [];
            list.push(...matched);
            incidentsByType.set(key, list);
          }
          const sample = peaks.get(id);
          const budget = budgets.get(id);
          if (sample) {
            const expected = positive(job.mem_expected_mib) ?? budget?.expected;
            const maximum = positive(job.mem_max_mib) ?? budget?.maximum;
            observations.push({
              ...sample,
              ...(expected === undefined ? {} : { expected }),
              ...(maximum === undefined ? {} : { maximum }),
              workflow: job.workflow_name,
              name: job.name,
            });
          }
        }
      }),
    );
  }
  return aggregateProfiles(observations).map((profile) => ({
    ...profile,
    incidents: incidentsByType.get(profile.key) ?? [],
  }));
}

function positive(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
