import * as v from "valibot";

import { readResponseJsonValidated } from "../api-validate";
import { parseUtcTimestampMs } from "../time";
import {
  incidentSources,
  memoryIncident,
  readMemoryHistory,
  type Incident,
  type Load,
} from "./memory-history";
import { element, href, link } from "./views";

interface Sample {
  job: number;
  run: number;
  attempt: number;
  time: number;
  mib: number;
  expected?: number;
  maximum?: number;
}

interface Observation extends Sample {
  workflow: string;
  name: string;
}

interface Profile {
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

function exceeds(peak: Observation, budget: "expected" | "maximum"): boolean {
  const limit = peak[budget];
  return limit !== undefined && peak.mib > limit;
}

function mib(value: number): string {
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} MiB`;
}

function profileHref(path: string[], key: string): string {
  return `${href(path)}?${new URLSearchParams({ profile: key })}`;
}

function jobLink(path: string[], peak: Observation, label: string): HTMLAnchorElement {
  return link(label, href([...path, String(peak.run), String(peak.job)], peak.attempt));
}

function chart(
  title: string,
  rows: { label: string | Node; value: number; display: string; peak?: Observation }[],
): HTMLElement {
  const figure = element("figure");
  figure.className = "profile-chart";
  figure.append(element("figcaption", title));
  const scale = rows.reduce(
    (max, row) => Math.max(max, row.value, row.peak?.expected ?? 0, row.peak?.maximum ?? 0),
    1,
  );
  for (const { label, value, display, peak } of rows) {
    const row = element("div");
    const bar = element("span");
    bar.className = "profile-bar";
    bar.setAttribute("aria-hidden", "true");
    bar.style.width = `${String((100 * value) / scale)}%`;
    const track = element("span");
    track.className = "profile-track";
    track.append(bar);
    for (const budget of ["expected", "maximum"] as const) {
      const limit = peak?.[budget];
      if (limit === undefined) continue;
      const marker = element("span");
      marker.className = `profile-limit profile-limit-${budget}`;
      marker.style.left = `${String((100 * limit) / scale)}%`;
      marker.title = `${budget === "expected" ? "Expected" : "Maximum"} budget ${mib(limit)}`;
      track.append(marker);
    }
    const caption = element("span");
    caption.append(label);
    row.append(caption, track, element("span", display));
    figure.append(row);
  }
  return figure;
}

function renderProfile(root: HTMLElement, path: string[], profile: Profile): void {
  const { workflow, name, peaks, max, p95 } = profile;
  root.append(element("h1", `${workflow} / ${name}`));
  const binWidth = Math.max(1, Math.ceil(max / 8));
  const count = Math.max(1, Math.ceil(max / binWidth));
  const bins = Array<number>(count).fill(0);
  for (const peak of peaks) {
    const index = Math.min(count - 1, Math.floor(peak.mib / binWidth));
    bins[index] = (bins[index] ?? 0) + 1;
  }
  const runs = new Map<string, Observation>();
  for (const peak of peaks) {
    const key = `${String(peak.run)}/${String(peak.attempt)}`;
    if ((runs.get(key)?.mib ?? -1) < peak.mib) runs.set(key, peak);
  }
  const recent = [...runs.values()].sort((a, b) => a.time - b.time).slice(-20);
  root.append(
    chart(
      "Peak RSS distribution",
      bins.map((value, i) => ({
        label: `${String(i * binWidth)}–${mib((i + 1) * binWidth)}`,
        value,
        display: String(value),
      })),
    ),
    chart(
      "Peak RSS by recent run",
      recent.map((peak) => ({
        label: jobLink(path, peak, `Run ${String(peak.run)} · attempt ${String(peak.attempt)}`),
        value: peak.mib,
        display: mib(peak.mib),
        peak,
      })),
    ),
  );
  const budgets = element("ul");
  for (const [field, label] of [
    ["expected", "Expected"],
    ["maximum", "Maximum"],
  ] as const) {
    const limits = new Set(
      peaks.flatMap((peak) => (peak[field] === undefined ? [] : [peak[field]])),
    );
    if (limits.size) {
      const item = element("li");
      const legend = element("span");
      legend.className = `profile-legend profile-limit-${field}`;
      legend.setAttribute("aria-hidden", "true");
      item.append(
        legend,
        `${label} budget ${[...limits]
          .sort((a, b) => a - b)
          .map(mib)
          .join(", ")}`,
      );
      budgets.append(item);
    }
  }
  if (budgets.childElementCount) root.append(budgets);
  const outliers = element("section");
  outliers.id = "outliers";
  outliers.append(element("h2", "Jobs at or above p95"));
  const jobs = element("ul");
  jobs.id = "sampled-jobs";
  const outlierJobs = element("ul");
  const expectedJobs = element("ul");
  const maximumJobs = element("ul");
  for (const peak of [...peaks].sort((a, b) => b.mib - a.mib || b.time - a.time)) {
    const item = element("li");
    item.append(
      jobLink(path, peak, `Run ${String(peak.run)} · job ${String(peak.job)}`),
      ` · ${mib(peak.mib)}`,
    );
    if (exceeds(peak, "expected")) {
      item.append(` · Over expected budget (${mib(peak.expected ?? 0)})`);
      expectedJobs.append(item.cloneNode(true));
    }
    if (exceeds(peak, "maximum")) {
      item.append(` · Memory contract violation (${mib(peak.maximum ?? 0)} maximum)`);
      maximumJobs.append(item.cloneNode(true));
    }
    jobs.append(item);
    if (peak.mib >= p95) outlierJobs.append(item.cloneNode(true));
  }
  outliers.append(outlierJobs);
  root.append(outliers, element("h2", "All sampled jobs"), jobs);
  for (const [id, title, list] of [
    ["over-expected", "Jobs over expected memory", expectedJobs],
    ["over-maximum", "Memory contract violations", maximumJobs],
    [
      "suspensions",
      "Suspensions",
      incidentSources(
        path[0] ?? "",
        (profile.incidents ?? []).filter((item) => item.kind === "suspension"),
      ),
    ],
    [
      "oom-kills",
      "OOM kills",
      incidentSources(
        path[0] ?? "",
        (profile.incidents ?? []).filter((item) => item.kind === "oom"),
      ),
    ],
  ] as const) {
    const heading = element("h2", title);
    heading.id = id;
    root.append(heading, list.childElementCount ? list : element("p", "No matching jobs."));
  }
}

export function renderProfiles(
  root: HTMLElement,
  path: string[],
  profiles: Profile[],
  key: string,
): void {
  const nav = element("nav");
  nav.setAttribute("aria-label", "Breadcrumb");
  nav.append(link(path.join("/"), href(path)));
  if (key) nav.append(" / ", link("Memory profiles", profileHref(path, "")));
  root.replaceChildren(nav);
  if (key) {
    const profile = profiles.find((entry) => entry.key === key);
    if (profile) {
      renderProfile(root, path, profile);
      return;
    }
  }
  root.append(element("h1", "Memory profiles"));
  if (!profiles.length || key) {
    root.append(element("p", "No job memory samples retained by Signal for this view."));
    return;
  }
  root.append(
    element(
      "p",
      "Percentiles use one observed peak per job execution. The over-expected share uses jobs with a recorded expected budget.",
    ),
  );
  const table = element("table");
  table.className = "profile-table";
  const header = table.createTHead().insertRow();
  for (const label of [
    "Workflow / job",
    "p50 peak RSS",
    "p95 peak RSS",
    "Max peak RSS",
    "Sampled jobs",
    "Run attempts",
    "Over expected",
    "Memory contract violations",
    "Suspensions",
    "OOM kills",
  ]) {
    const cell = element("th", label);
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  for (const profile of profiles) {
    const row = body.insertRow();
    const url = profileHref(path, profile.key);
    const label = element("th");
    label.scope = "row";
    label.append(link(`${profile.workflow} / ${profile.name}`, url));
    row.append(label);
    const expected = profile.peaks.filter((peak) => peak.expected !== undefined).length;
    const maximum = profile.peaks.some((peak) => peak.maximum !== undefined);
    const runAttempts = new Set(
      profile.peaks.map(({ run, attempt }) => `${String(run)}/${String(attempt)}`),
    ).size;
    const over = profile.peaks.filter((peak) => exceeds(peak, "expected")).length;
    const violations = profile.peaks.filter((peak) => exceeds(peak, "maximum")).length;
    const share = expected
      ? `${String(over)} / ${String(expected)} (${((over / expected) * 100).toFixed(1)}%)`
      : "No budget";
    for (const [value, target] of [
      [mib(profile.p50), "sampled-jobs"],
      [mib(profile.p95), "outliers"],
      [mib(profile.max), "outliers"],
      [String(profile.peaks.length), "sampled-jobs"],
      [String(runAttempts), "sampled-jobs"],
      [share, "over-expected"],
      [maximum ? String(violations) : "No budget", "over-maximum"],
      [
        String((profile.incidents ?? []).filter((item) => item.kind === "suspension").length),
        "suspensions",
      ],
      [String((profile.incidents ?? []).filter((item) => item.kind === "oom").length), "oom-kills"],
    ] as const) {
      row.insertCell().append(link(value, `${url}#${target}`));
    }
  }
  root.append(table);
}
