import * as v from "valibot";

import { parseValidatedJson, readResponseJsonValidated, validateJsonValue } from "../api-validate";
import { renderArtifactTransfers, type ArtifactTransfer } from "./artifact-transfers";

const ArtifactTransferSchema = v.object({
  mode: v.string(),
  key: v.optional(v.string()),
  handoff_ms: v.optional(v.number()),
  bytes: v.optional(v.number()),
  sha256_ok: v.optional(v.boolean()),
  action: v.optional(v.string()),
  status: v.optional(v.string()),
});

const RunSchema = v.object({
  id: v.number(),
  run_attempt: v.number(),
  status: v.string(),
  conclusion: v.optional(v.nullable(v.string())),
  name: v.optional(v.nullable(v.string())),
  html_url: v.optional(v.nullable(v.string())),
  head_sha: v.optional(v.nullable(v.string())),
  artifact_transfers: v.optional(v.array(ArtifactTransferSchema)),
});

const JobSchema = v.object({
  ...RunSchema.entries,
  run_id: v.number(),
  run_url: v.optional(v.nullable(v.string())),
  runner_id: v.optional(v.nullable(v.number())),
  runner_name: v.optional(v.nullable(v.string())),
});

const OrgReposSchema = v.object({ repos: v.array(v.string()) });
const RepoRunsSchema = v.object({ runs: v.array(RunSchema) });
const RunSnapshotSchema = v.object({
  org: v.string(),
  repo: v.string(),
  run: RunSchema,
  jobs: v.array(JobSchema),
});

// Signal #148 defines snapshot projections separately from forge-events envelopes.
interface Run {
  id: number;
  run_attempt: number;
  status: string;
  conclusion?: string | null | undefined;
  name?: string | null | undefined;
  html_url?: string | null | undefined;
  head_sha?: string | null | undefined;
  artifact_transfers?: ArtifactTransfer[] | undefined;
}

interface Job extends Run {
  run_id: number;
  run_url?: string | null | undefined;
  runner_id?: number | null | undefined;
  runner_name?: string | null | undefined;
}

type Load = (path: string) => Promise<Response>;
type Projection =
  | { kind: "org"; path: string[]; repos: string[] }
  | { kind: "repo"; path: string[]; runs: Run[] }
  | { kind: "run"; path: string[]; run: Run; jobs: Job[] }
  | { kind: "job"; path: string[]; run: Run; job: Job; step: number | undefined };
type View = Projection & { seq: string | null };

async function snapshot<T>(
  load: Load,
  path: string,
  schema: v.GenericSchema<unknown, T>,
): Promise<{ data: T; seq: string | null }> {
  const response = await load(path);
  if (response.status === 401 || response.status === 403)
    throw new Error("Access denied for this organization.");
  if (response.status === 404) throw new Error("Signal has no snapshot for this view.");
  if (!response.ok)
    throw new Error(`Signal snapshots unavailable (HTTP ${String(response.status)}).`);
  return {
    data: await readResponseJsonValidated(response, schema, path),
    seq: response.headers.get("X-Event-ID"),
  };
}

const StreamSnapshotSchema = v.object({ seq: v.nullable(v.string()), state: v.unknown() });

export function replaceLiveView(view: View, payload: string): View {
  const { seq, state } = parseValidatedJson(payload, StreamSnapshotSchema, "Signal snapshot");
  if (view.kind === "org") {
    return { ...view, ...validateJsonValue(state, OrgReposSchema, "Signal org snapshot"), seq };
  }
  if (view.kind !== "job") return view;
  const job = validateJsonValue(state, JobSchema, "Signal job snapshot");
  if (
    job.id !== view.job.id ||
    job.run_id !== view.run.id ||
    job.run_attempt !== view.run.run_attempt
  ) {
    throw new Error("Signal snapshot does not match this job.");
  }
  return { ...view, job, seq };
}

export function isNewerProjection(seq: string | null, current: string | null): boolean {
  return current === null || (seq !== null && seq > current);
}

export async function loadView(
  path: string[],
  load: Load,
  query = new URLSearchParams(),
): Promise<View> {
  const [org, repo, runId, jobId, step] = path;
  if (
    path.length > 5 ||
    org === undefined ||
    path.some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..") ||
    path.slice(2).some((part) => !/^[1-9]\d*$/.test(part))
  )
    throw new Error("Invalid run view address.");
  const base = `/orgs/${org}/repos`;
  const cursor = query.get("after");
  const after = cursor === null ? "" : `?after=${encodeURIComponent(cursor)}`;
  if (repo === undefined) {
    const { data, seq } = await snapshot(load, base + after, OrgReposSchema);
    return { kind: "org", path, ...data, seq };
  }
  if (runId === undefined) {
    const { data, seq } = await snapshot(load, `${base}/${repo}${after}`, RepoRunsSchema);
    return { kind: "repo", path, ...data, seq };
  }
  const params = new URLSearchParams();
  const attempt = query.get("attempt");
  if (attempt !== null) params.set("attempt", attempt);
  if (cursor !== null && jobId === undefined) params.set("after", cursor);
  const runPath = `/runs/${runId}${params.size ? `?${params}` : ""}`;
  const [{ data: result, seq }, jobSnapshot] = await Promise.all([
    snapshot(load, runPath, RunSnapshotSchema),
    jobId !== undefined ? snapshot(load, `/jobs/${jobId}`, JobSchema) : undefined,
  ]);
  const job = jobSnapshot?.data;
  if (
    result.org !== org ||
    result.repo !== repo ||
    (job && (job.run_id !== result.run.id || job.run_attempt !== result.run.run_attempt))
  ) {
    throw new Error("This run or job does not belong to the selected view.");
  }
  if (jobSnapshot)
    return {
      kind: "job",
      path,
      run: result.run,
      job: jobSnapshot.data,
      seq: jobSnapshot.seq,
      step: step === undefined ? undefined : Number(step),
    };
  return { kind: "run", path, run: result.run, jobs: result.jobs, seq };
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function href(path: string[], attempt?: number): string {
  return `/v2/${path.map(encodeURIComponent).join("/")}${attempt === undefined ? "" : `?attempt=${String(attempt)}`}`;
}

export function link(label: string, url: string): HTMLAnchorElement {
  const node = element("a", label);
  node.href = url;
  return node;
}

function githubLink(root: HTMLElement, label: string, value?: string | null): void {
  if (value === undefined || value === null || value === "") return;
  try {
    const url = new URL(value);
    if (url.origin === "https://github.com" && !url.username && !url.password)
      root.append(link(label, url.href), " ");
  } catch {
    // Invalid webhook URL.
  }
}

function list(root: HTMLElement, links: HTMLAnchorElement[], empty: string): void {
  if (!links.length) {
    root.append(element("p", empty));
    return;
  }
  const rows = element("ul");
  for (const anchor of links) {
    const row = element("li");
    row.append(anchor);
    rows.append(row);
  }
  root.append(rows);
}

function nextPage(
  root: HTMLElement,
  path: string[],
  count: number,
  last?: string | number,
  attempt?: number,
): void {
  if (count < 50 || last === undefined) return;
  const url = new URL(href(path, attempt), location.origin);
  url.searchParams.set("after", String(last));
  root.append(link("Next page", url.pathname + url.search));
}

function description(entity: Run): string {
  return `${entity.name ?? `Run ${String(entity.id)}`} · ${entity.conclusion ?? entity.status}`;
}

export function renderView(root: HTMLElement, view: View): void {
  const { path } = view;
  const nav = element("nav");
  nav.setAttribute("aria-label", "Breadcrumb");
  nav.append(link("Run explorer", "/v2"));
  const attempt = view.kind === "run" || view.kind === "job" ? view.run.run_attempt : undefined;
  path.forEach((part, i) => {
    nav.append(" / ", link(part, href(path.slice(0, i + 1), i >= 2 ? attempt : undefined)));
  });
  root.replaceChildren(nav);
  switch (view.kind) {
    case "org":
      root.append(element("h1", path[0]), link("Fleet memory", `${href(path)}?memory`));
      list(
        root,
        view.repos.map((repo) => link(repo, href([...path, repo]))),
        "No repositories observed.",
      );
      nextPage(root, path, view.repos.length, view.repos.at(-1));
      return;
    case "repo":
      root.append(
        element("h1", path.slice(0, 2).join("/")),
        link("Memory profiles", `${href(path)}?profile=`),
      );
      list(
        root,
        view.runs.map((run) =>
          link(description(run), href([...path, String(run.id)], run.run_attempt)),
        ),
        "No runs observed.",
      );
      nextPage(root, path, view.runs.length, view.runs.at(-1)?.id);
      return;
    case "run":
      root.append(element("h1", description(view.run)));
      break;
    case "job":
      root.append(
        element(
          "h1",
          view.step === undefined ? description(view.job) : `Step ${String(view.step)}`,
        ),
      );
      githubLink(root, "GitHub job", view.job.html_url);
      break;
  }
  const repository = `https://github.com/${path.slice(0, 2).map(encodeURIComponent).join("/")}`;
  githubLink(
    root,
    "GitHub run",
    view.run.html_url ?? (view.kind === "job" ? view.job.run_url : undefined),
  );
  const sha = (view.kind === "job" ? view.job.head_sha : undefined) ?? view.run.head_sha;
  if (sha !== undefined && sha !== null && sha !== "")
    githubLink(root, "GitHub commit", `${repository}/commit/${encodeURIComponent(sha)}`);
  if (view.kind === "run") {
    const runTransfers = [
      ...(view.run.artifact_transfers ?? []),
      ...view.jobs.flatMap((job) => job.artifact_transfers ?? []),
    ];
    if (runTransfers.length > 0) {
      const strip = element("div");
      strip.className = "artifact-transfers";
      strip.setAttribute("aria-label", "Artifact transfers");
      renderArtifactTransfers(strip, runTransfers);
      root.append(strip);
    }
    list(
      root,
      view.jobs.map((job) => link(description(job), href([...path, String(job.id)], attempt))),
      "No jobs observed.",
    );
    nextPage(root, path, view.jobs.length, view.jobs.at(-1)?.id, attempt);
    return;
  }
  if (view.job.runner_id !== undefined && view.job.runner_id !== null && view.job.runner_id > 0)
    githubLink(
      root,
      view.job.runner_name ?? "GitHub runner",
      `${repository}/settings/actions/runners/${String(view.job.runner_id)}`,
    );
  const jobTransfers = view.job.artifact_transfers ?? [];
  if (jobTransfers.length > 0) {
    const strip = element("div");
    strip.className = "artifact-transfers";
    strip.setAttribute("aria-label", "Artifact transfers");
    renderArtifactTransfers(strip, jobTransfers);
    root.append(strip);
  }
  if (view.step === undefined) root.append(element("h2", "Memory timeline"));
}
