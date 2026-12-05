// The run explorer pages that come from a Signal snapshot: an organization's repositories,
// a repository's runs, a run's jobs, and the head of a job or step page.
import { Fragment, type ReactElement, type ReactNode } from "react";

import { href, type Job, type Run, type View } from "../../run-views/views";
import { type Island, mountIsland } from "../island";
import { ArtifactTransferStrip } from "./artifact-transfers";

const PAGE_SIZE = 50;

function description(entity: Run): string {
  return `${entity.name ?? `Run ${String(entity.id)}`} · ${entity.conclusion ?? entity.status}`;
}

/** `value` when it is a plain https://github.com URL, else `null`. */
function githubUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  try {
    const url = new URL(value);
    const trusted = url.origin === "https://github.com" && !url.username && !url.password;
    return trusted ? url.href : null;
  } catch {
    return null;
  }
}

function GithubLink(props: {
  readonly label: string;
  readonly url: string | null | undefined;
}): ReactElement | null {
  const url = githubUrl(props.url);
  if (url === null) return null;
  return (
    <>
      <a href={url}>{props.label}</a>{" "}
    </>
  );
}

interface LinkItem {
  readonly key: string;
  readonly label: string;
  readonly url: string;
}

function LinkList(props: {
  readonly items: readonly LinkItem[];
  readonly empty: string;
}): ReactElement {
  if (props.items.length === 0) return <p>{props.empty}</p>;
  return (
    <ul>
      {props.items.map((item) => (
        <li key={item.key}>
          <a href={item.url}>{item.label}</a>
        </li>
      ))}
    </ul>
  );
}

/** Link to the page after `last`, shown when this page is full. */
function NextPage(props: {
  readonly path: readonly string[];
  readonly count: number;
  readonly last: string | number | undefined;
  readonly attempt?: number | undefined;
}): ReactElement | null {
  if (props.count < PAGE_SIZE || props.last === undefined) return null;
  const url = new URL(href(props.path, props.attempt), location.origin);
  url.searchParams.set("after", String(props.last));
  return <a href={url.pathname + url.search}>Next page</a>;
}

function Breadcrumb(props: {
  readonly path: readonly string[];
  readonly attempt: number | undefined;
}): ReactElement {
  const { path, attempt } = props;
  return (
    <nav aria-label="Breadcrumb">
      <a href="/v2">Run explorer</a>
      {path.map((part, index) => (
        // A path can repeat a segment, so the position is part of the key.
        <Fragment key={`${String(index)}:${part}`}>
          {" / "}
          <a href={href(path.slice(0, index + 1), index >= 2 ? attempt : undefined)}>{part}</a>
        </Fragment>
      ))}
    </nav>
  );
}

function repositoryUrl(path: readonly string[]): string {
  return `https://github.com/${path.slice(0, 2).map(encodeURIComponent).join("/")}`;
}

function commitUrl(path: readonly string[], sha: string | null | undefined): string | null {
  if (sha === undefined || sha === null || sha === "") return null;
  return `${repositoryUrl(path)}/commit/${encodeURIComponent(sha)}`;
}

function OrgBody({ view }: { readonly view: View & { kind: "org" } }): ReactElement {
  const { path, repos } = view;
  return (
    <>
      <h1>{path[0]}</h1>
      <a href={`${href(path)}?memory`}>Fleet memory</a>
      <LinkList
        items={repos.map((repo) => ({ key: repo, label: repo, url: href([...path, repo]) }))}
        empty="No repositories observed."
      />
      <NextPage path={path} count={repos.length} last={repos.at(-1)} />
    </>
  );
}

function RepoBody({ view }: { readonly view: View & { kind: "repo" } }): ReactElement {
  const { path, runs } = view;
  return (
    <>
      <h1>{path.slice(0, 2).join("/")}</h1>
      <a href={`${href(path)}?profile=`}>Memory profiles</a>
      <LinkList
        items={runs.map((run) => ({
          key: `${String(run.id)}:${String(run.run_attempt)}`,
          label: description(run),
          url: href([...path, String(run.id)], run.run_attempt),
        }))}
        empty="No runs observed."
      />
      <NextPage path={path} count={runs.length} last={runs.at(-1)?.id} />
    </>
  );
}

function RunBody({ view }: { readonly view: View & { kind: "run" } }): ReactElement {
  const { path, run, jobs } = view;
  const attempt = run.run_attempt;
  const transfers = [
    ...(run.artifact_transfers ?? []),
    ...jobs.flatMap((job) => job.artifact_transfers ?? []),
  ];
  return (
    <>
      <h1>{description(run)}</h1>
      <GithubLink label="GitHub run" url={run.html_url} />
      <GithubLink label="GitHub commit" url={commitUrl(path, run.head_sha)} />
      <ArtifactTransferStrip transfers={transfers} />
      <LinkList
        items={jobs.map((job) => ({
          key: String(job.id),
          label: description(job),
          url: href([...path, String(job.id)], attempt),
        }))}
        empty="No jobs observed."
      />
      <NextPage path={path} count={jobs.length} last={jobs.at(-1)?.id} attempt={attempt} />
    </>
  );
}

function runnerUrl(path: readonly string[], job: Job): string | null {
  const id = job.runner_id;
  if (id === undefined || id === null || id <= 0) return null;
  return `${repositoryUrl(path)}/settings/actions/runners/${String(id)}`;
}

function JobBody(props: {
  readonly view: View & { kind: "job" };
  readonly title: string | undefined;
}): ReactElement {
  const { path, run, job, step } = props.view;
  const fallback = step === undefined ? description(job) : `Step ${String(step)}`;
  return (
    <>
      <h1>{props.title ?? fallback}</h1>
      <GithubLink label="GitHub job" url={job.html_url} />
      <GithubLink label="GitHub run" url={run.html_url ?? job.run_url} />
      <GithubLink label="GitHub commit" url={commitUrl(path, job.head_sha ?? run.head_sha)} />
      <GithubLink label={job.runner_name ?? "GitHub runner"} url={runnerUrl(path, job)} />
      <ArtifactTransferStrip transfers={job.artifact_transfers ?? []} />
      {step === undefined && <h2>Memory timeline</h2>}
    </>
  );
}

function body(view: View, title: string | undefined): ReactNode {
  switch (view.kind) {
    case "org":
      return <OrgBody view={view} />;
    case "repo":
      return <RepoBody view={view} />;
    case "run":
      return <RunBody view={view} />;
    case "job":
      return <JobBody view={view} title={title} />;
  }
}

export interface SnapshotViewProps {
  readonly view: View;
  /** Replaces the heading of a step page once the step's name is known. */
  readonly title?: string | undefined;
}

export function SnapshotView({ view, title }: SnapshotViewProps): ReactElement {
  const attempt = view.kind === "run" || view.kind === "job" ? view.run.run_attempt : undefined;
  return (
    <>
      <Breadcrumb path={view.path} attempt={attempt} />
      {body(view, title)}
    </>
  );
}

const islands = new WeakMap<HTMLElement, Island<SnapshotViewProps>>();

/** Render `view` into `root`, which this function owns from the first call on. */
export function renderView(root: HTMLElement, view: View, title?: string): void {
  let island = islands.get(root);
  if (island === undefined) {
    island = mountIsland(root, SnapshotView);
    islands.set(root, island);
  }
  island.render({ view, title });
}

/** The explorer's home page: the organizations the viewer can open. */
export function Organizations(props: {
  readonly orgs: readonly string[];
  /** Whether the viewer may open the operator console. */
  readonly operator: boolean;
}): ReactElement {
  return (
    <>
      <h1>Your organizations</h1>
      <ul>
        {props.orgs.map((org) => (
          <li key={org}>
            <a href={href([org])}>{org}</a>
          </li>
        ))}
      </ul>
      {props.operator && <a href="/v2/operator">Fleet policy and routing overrides</a>}
    </>
  );
}

/** Shown when a page cannot start. */
export function StartError(props: {
  readonly message: string;
  readonly retryUrl: string;
}): ReactElement {
  return (
    <>
      <h1>Run explorer</h1>
      <p role="alert">{props.message}</p>
      <a href={props.retryUrl}>Retry</a>
      <a href="/v2">Run explorer home</a>
    </>
  );
}
