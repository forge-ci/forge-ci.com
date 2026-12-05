// Memory profiles of a repository: the table of job types, and one job type's charts
// and job lists.
import type { ReactElement, ReactNode } from "react";

import type { Incident } from "../../run-views/memory-history";
import type { Observation, Profile } from "../../run-views/memory-profiles";
import { href } from "../../run-views/views";
import { IncidentSources } from "./fleet-memory";
import { cn } from "../cn";
import { A, H1, H2, Li, P, Table, Td, Th, Ul } from "../ui/document";

function exceeds(peak: Observation, budget: "expected" | "maximum"): boolean {
  const limit = peak[budget];
  return limit !== undefined && peak.mib > limit;
}

function mib(value: number): string {
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} MiB`;
}

function profileHref(path: readonly string[], key: string): string {
  return `${href(path)}?${new URLSearchParams({ profile: key }).toString()}`;
}

function jobHref(path: readonly string[], peak: Observation): string {
  return href([...path, String(peak.run), String(peak.job)], peak.attempt);
}

/** The marker of a memory budget: dashed for the expected one, solid for the maximum. */
const LIMIT = {
  expected: "border-dashed border-slate-warn",
  maximum: "border-slate-err",
} as const;

const BUDGETS = [
  ["expected", "Expected"],
  ["maximum", "Maximum"],
] as const;

interface ChartRow {
  readonly key: string;
  readonly label: ReactNode;
  readonly value: number;
  readonly display: string;
  /** Draws the job's budget markers on the row. */
  readonly peak?: Observation;
}

/** Horizontal bars on one shared scale that also fits every budget marker. */
function BarChart(props: {
  readonly title: string;
  readonly rows: readonly ChartRow[];
}): ReactElement {
  const scale = props.rows.reduce(
    (max, row) => Math.max(max, row.value, row.peak?.expected ?? 0, row.peak?.maximum ?? 0),
    1,
  );
  const percent = (value: number): string => `${String((100 * value) / scale)}%`;
  return (
    <figure className="my-4 max-w-[48rem] overflow-x-auto">
      <figcaption className="mt-4 mb-2 font-bold">{props.title}</figcaption>
      {props.rows.map((row) => (
        <div
          key={row.key}
          className="my-[0.3rem] grid grid-cols-[minmax(8rem,1fr)_minmax(2rem,2fr)_6rem] items-center gap-2"
        >
          <span>{row.label}</span>
          <span className="relative">
            <span
              className="block h-3 bg-slate-accent"
              aria-hidden="true"
              style={{ width: percent(row.value) }}
            />
            {BUDGETS.map(([budget, label]) => {
              const limit = row.peak?.[budget];
              if (limit === undefined) return null;
              return (
                <span
                  key={budget}
                  className={cn(
                    "absolute -top-[0.2rem] -bottom-[0.2rem] border-l-2",
                    LIMIT[budget],
                  )}
                  data-limit={budget}
                  style={{ left: percent(limit) }}
                  title={`${label} budget ${mib(limit)}`}
                />
              );
            })}
          </span>
          <span>{row.display}</span>
        </div>
      ))}
    </figure>
  );
}

/** One sampled job: its peak, and which budgets the peak went over. */
function JobItem(props: {
  readonly path: readonly string[];
  readonly peak: Observation;
  /** Leave the contract violation out, as the over-expected list does. */
  readonly expectedOnly?: boolean | undefined;
}): ReactElement {
  const { path, peak } = props;
  return (
    <Li>
      <A href={jobHref(path, peak)}>{`Run ${String(peak.run)} · job ${String(peak.job)}`}</A>
      {` · ${mib(peak.mib)}`}
      {exceeds(peak, "expected") && ` · Over expected budget (${mib(peak.expected ?? 0)})`}
      {props.expectedOnly !== true &&
        exceeds(peak, "maximum") &&
        ` · Memory contract violation (${mib(peak.maximum ?? 0)} maximum)`}
    </Li>
  );
}

function JobList(props: {
  readonly id?: string;
  readonly path: readonly string[];
  readonly peaks: readonly Observation[];
  readonly expectedOnly?: boolean | undefined;
}): ReactElement {
  return (
    <Ul id={props.id}>
      {props.peaks.map((peak) => (
        <JobItem key={peak.job} path={props.path} peak={peak} expectedOnly={props.expectedOnly} />
      ))}
    </Ul>
  );
}

/** The distribution of job peaks in eight bins, and the peak of each recent run. */
function ProfileCharts(props: {
  readonly path: readonly string[];
  readonly profile: Profile;
}): ReactElement {
  const { path } = props;
  const { peaks, max } = props.profile;
  const binWidth = Math.max(1, Math.ceil(max / 8));
  const binCount = Math.max(1, Math.ceil(max / binWidth));
  const bins = Array<number>(binCount).fill(0);
  for (const peak of peaks) {
    const index = Math.min(binCount - 1, Math.floor(peak.mib / binWidth));
    bins[index] = (bins[index] ?? 0) + 1;
  }
  // The highest peak of each run attempt, for the 20 latest.
  const runs = new Map<string, Observation>();
  for (const peak of peaks) {
    const key = `${String(peak.run)}/${String(peak.attempt)}`;
    if ((runs.get(key)?.mib ?? -1) < peak.mib) runs.set(key, peak);
  }
  const recent = [...runs.values()].sort((a, b) => a.time - b.time).slice(-20);

  return (
    <>
      <BarChart
        title="Peak RSS distribution"
        rows={bins.map((value, i) => ({
          key: String(i),
          label: `${String(i * binWidth)}–${mib((i + 1) * binWidth)}`,
          value,
          display: String(value),
        }))}
      />
      <BarChart
        title="Peak RSS by recent run"
        rows={recent.map((peak) => ({
          key: `${String(peak.run)}/${String(peak.attempt)}`,
          label: (
            <A href={jobHref(path, peak)}>
              {`Run ${String(peak.run)} · attempt ${String(peak.attempt)}`}
            </A>
          ),
          value: peak.mib,
          display: mib(peak.mib),
          peak,
        }))}
      />
    </>
  );
}

function ProfilePage(props: {
  readonly path: readonly string[];
  readonly profile: Profile;
}): ReactElement {
  const { path, profile } = props;
  const { peaks, p95 } = profile;
  const org = path[0] ?? "";

  const budgets = BUDGETS.flatMap(([field, label]) => {
    const limits = new Set(
      peaks.flatMap((peak) => (peak[field] === undefined ? [] : [peak[field]])),
    );
    if (limits.size === 0) return [];
    const values = [...limits].sort((a, b) => a - b).map(mib);
    return [{ field, text: `${label} budget ${values.join(", ")}` }];
  });

  const bySize = [...peaks].sort((a, b) => b.mib - a.mib || b.time - a.time);
  const incidents = profile.incidents ?? [];
  const sections: (readonly [string, string, ReactElement | null])[] = [
    ["over-expected", "Jobs over expected memory", jobs(bySize, "expected", true)],
    ["over-maximum", "Memory contract violations", jobs(bySize, "maximum", false)],
    ["suspensions", "Suspensions", sources("suspension")],
    ["oom-kills", "OOM kills", sources("oom")],
  ];

  function jobs(
    sorted: readonly Observation[],
    budget: "expected" | "maximum",
    expectedOnly: boolean,
  ): ReactElement | null {
    const over = sorted.filter((peak) => exceeds(peak, budget));
    if (over.length === 0) return null;
    return <JobList path={path} peaks={over} expectedOnly={expectedOnly} />;
  }

  function sources(kind: Incident["kind"]): ReactElement | null {
    const matching = incidents.filter((item) => item.kind === kind);
    if (matching.length === 0) return null;
    return <IncidentSources org={org} incidents={matching} />;
  }

  return (
    <>
      <H1>{`${profile.workflow} / ${profile.name}`}</H1>
      <ProfileCharts path={path} profile={profile} />
      {budgets.length > 0 && (
        <Ul>
          {budgets.map(({ field, text }) => (
            <Li key={field}>
              <span
                className={cn(
                  "mr-[0.4rem] inline-block h-[1em] border-l-2 align-middle",
                  LIMIT[field],
                )}
                aria-hidden="true"
              />
              {text}
            </Li>
          ))}
        </Ul>
      )}
      <section id="outliers">
        <H2>Jobs at or above p95</H2>
        <JobList path={path} peaks={bySize.filter((peak) => peak.mib >= p95)} />
      </section>
      <H2>All sampled jobs</H2>
      <JobList id="sampled-jobs" path={path} peaks={bySize} />
      {sections.map(([id, title, list]) => (
        <ProfileSection key={id} id={id} title={title}>
          {list}
        </ProfileSection>
      ))}
    </>
  );
}

function ProfileSection(props: {
  readonly id: string;
  readonly title: string;
  readonly children: ReactElement | null;
}): ReactElement {
  return (
    <>
      <H2 id={props.id}>{props.title}</H2>
      {props.children ?? <P>No matching jobs.</P>}
    </>
  );
}

const PROFILE_COLUMNS = [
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
] as const;

/** One row of the profiles table. Every value links to the part of the profile behind it. */
function ProfileRow(props: {
  readonly path: readonly string[];
  readonly profile: Profile;
}): ReactElement {
  const { profile } = props;
  const url = profileHref(props.path, profile.key);
  const budgeted = profile.peaks.filter((peak) => peak.expected !== undefined).length;
  const hasMaximum = profile.peaks.some((peak) => peak.maximum !== undefined);
  const runAttempts = new Set(
    profile.peaks.map(({ run, attempt }) => `${String(run)}/${String(attempt)}`),
  ).size;
  const over = profile.peaks.filter((peak) => exceeds(peak, "expected")).length;
  const violations = profile.peaks.filter((peak) => exceeds(peak, "maximum")).length;
  const share =
    budgeted > 0
      ? `${String(over)} / ${String(budgeted)} (${((over / budgeted) * 100).toFixed(1)}%)`
      : "No budget";
  const incidents = (kind: Incident["kind"]): string =>
    String((profile.incidents ?? []).filter((item) => item.kind === kind).length);
  const cells = [
    ["p50", mib(profile.p50), "sampled-jobs"],
    ["p95", mib(profile.p95), "outliers"],
    ["max", mib(profile.max), "outliers"],
    ["jobs", String(profile.peaks.length), "sampled-jobs"],
    ["attempts", String(runAttempts), "sampled-jobs"],
    ["over", share, "over-expected"],
    ["violations", hasMaximum ? String(violations) : "No budget", "over-maximum"],
    ["suspensions", incidents("suspension"), "suspensions"],
    ["oom", incidents("oom"), "oom-kills"],
  ] as const;
  return (
    <tr>
      <Th scope="row">
        <A href={url}>{`${profile.workflow} / ${profile.name}`}</A>
      </Th>
      {cells.map(([key, value, target]) => (
        <Td key={key}>
          <A href={`${url}#${target}`}>{value}</A>
        </Td>
      ))}
    </tr>
  );
}

export interface MemoryProfilesProps {
  /** Organization and repository. */
  readonly path: readonly string[];
  readonly profiles: readonly Profile[];
  /** Key of the profile to open; empty for the table of all profiles. */
  readonly profileKey: string;
}

export function MemoryProfiles({ path, profiles, profileKey }: MemoryProfilesProps): ReactElement {
  const profile =
    profileKey === "" ? undefined : profiles.find((entry) => entry.key === profileKey);
  return (
    <>
      <nav aria-label="Breadcrumb">
        <A href={href(path)}>{path.join("/")}</A>
        {profileKey !== "" && (
          <>
            {" / "}
            <A href={profileHref(path, "")}>Memory profiles</A>
          </>
        )}
      </nav>
      {profile !== undefined ? (
        <ProfilePage path={path} profile={profile} />
      ) : (
        <>
          <H1>Memory profiles</H1>
          {profiles.length === 0 || profileKey !== "" ? (
            <P>No job memory samples retained by Signal for this view.</P>
          ) : (
            <>
              <P>
                Percentiles use one observed peak per job execution. The over-expected share uses
                jobs with a recorded expected budget.
              </P>
              <Table className="profile-table">
                <thead>
                  <tr>
                    {PROFILE_COLUMNS.map((label) => (
                      <Th key={label} scope="col">
                        {label}
                      </Th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((entry) => (
                    <ProfileRow key={entry.key} path={path} profile={entry} />
                  ))}
                </tbody>
              </Table>
            </>
          )}
        </>
      )}
    </>
  );
}
