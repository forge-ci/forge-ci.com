import { parseFrames } from "../vendor/forge-events/client";
import { element, href, link } from "./views";

interface Sample {
  job: number;
  run: number;
  attempt: number;
  time: number;
  mib: number;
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

interface MemoryEvent {
  v?: number;
  kind?: string;
  org?: string;
  repo?: string;
  run_id?: number;
  run_attempt?: number;
  job_id?: number;
  ts?: string;
  data?: { current_mib?: number; rss_bytes?: number };
}

type Load = (path: string) => Promise<Response>;

interface JobSnapshot {
  id: number;
  run_id: number;
  run_attempt: number;
  name?: string | null;
  workflow_name?: string | null;
}

export async function loadProfiles(path: string[], load: Load): Promise<Profile[]> {
  const response = await load("/events");
  if (!response.ok || !response.body)
    throw new Error(`Signal memory events unavailable (HTTP ${String(response.status)}).`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const peaks = new Map<number, Sample>();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = parseFrames(buffer + decoder.decode(value, { stream: true }), (payload) => {
        if (!payload) return;
        const event = JSON.parse(payload) as MemoryEvent;
        if (event.kind === "resync")
          throw new Error("Signal could not replay the memory history. Retry this view.");
        if (event.v !== 1 || event.org !== path[0] || event.repo !== path[1]) return;
        const { job_id: job, run_id: run, run_attempt: attempt } = event;
        if (job === undefined || run === undefined || attempt === undefined) return;
        const time = Date.parse(event.ts ?? "");
        const mib =
          event.kind === "node.mem.sample"
            ? event.data?.current_mib
            : event.kind === "mem.sample" && typeof event.data?.rss_bytes === "number"
              ? event.data.rss_bytes / 1048576
              : undefined;
        if (typeof mib !== "number" || !Number.isFinite(mib) || mib < 0 || !Number.isFinite(time))
          return;
        if ((peaks.get(job)?.mib ?? -1) < mib) peaks.set(job, { job, run, attempt, time, mib });
      });
    }
  } finally {
    await reader.cancel();
  }
  const samples = [...peaks.values()];
  const observations: Observation[] = [];
  for (let i = 0; i < samples.length; i += 8) {
    await Promise.all(
      samples.slice(i, i + 8).map(async (sample) => {
        const jobResponse = await load(`/jobs/${String(sample.job)}`);
        if (jobResponse.status === 404) return;
        if (!jobResponse.ok)
          throw new Error(`Signal job snapshot unavailable (HTTP ${String(jobResponse.status)}).`);
        const job = (await jobResponse.json()) as JobSnapshot;
        if (
          job.id === sample.job &&
          job.run_id === sample.run &&
          job.run_attempt === sample.attempt &&
          typeof job.workflow_name === "string" &&
          job.workflow_name !== "" &&
          typeof job.name === "string" &&
          job.name !== ""
        )
          observations.push({ ...sample, workflow: job.workflow_name, name: job.name });
      }),
    );
  }
  return aggregateProfiles(observations);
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
  rows: { label: string | Node; value: number; display: string }[],
): HTMLElement {
  const figure = element("figure");
  figure.className = "profile-chart";
  figure.append(element("figcaption", title));
  const scale = Math.max(1, ...rows.map((row) => row.value));
  for (const { label, value, display } of rows) {
    const row = element("div");
    const bar = element("span");
    bar.className = "profile-bar";
    bar.setAttribute("aria-hidden", "true");
    bar.style.width = `${String((100 * value) / scale)}%`;
    const track = element("span");
    track.append(bar);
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
      })),
    ),
  );
  const outliers = element("section");
  outliers.id = "outliers";
  outliers.append(element("h2", "Jobs at or above p95"));
  const jobs = element("ul");
  jobs.id = "sampled-jobs";
  const outlierJobs = element("ul");
  for (const peak of [...peaks].sort((a, b) => b.mib - a.mib || b.time - a.time)) {
    const item = element("li");
    item.append(
      jobLink(path, peak, `Run ${String(peak.run)} · job ${String(peak.job)}`),
      ` · ${mib(peak.mib)}`,
    );
    jobs.append(item);
    if (peak.mib >= p95) outlierJobs.append(item.cloneNode(true));
  }
  outliers.append(outlierJobs);
  root.append(outliers, element("h2", "All sampled jobs"), jobs);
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
      "Percentiles use one observed peak per job execution in Signal’s retained history.",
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
    for (const value of [
      mib(profile.p50),
      mib(profile.p95),
      mib(profile.max),
      String(profile.peaks.length),
    ]) {
      row.insertCell().append(link(value, `${url}#sampled-jobs`));
    }
  }
  root.append(table);
}
