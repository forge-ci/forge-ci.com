// Memory profiles of a repository: the table of job types, and one job type's charts
// and job lists.
import type { ReactElement, ReactNode } from "react";

import type { Incident } from "../../run-views/memory-history";
import type { Observation, Profile } from "../../run-views/memory-profiles";
import { href } from "../../run-views/views";
import { IncidentSources } from "./fleet-memory";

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
    <figure className="profile-chart">
      <figcaption>{props.title}</figcaption>
      {props.rows.map((row) => (
        <div key={row.key}>
          <span>{row.label}</span>
          <span className="profile-track">
            <span
              className="profile-bar"
              aria-hidden="true"
              style={{ width: percent(row.value) }}
            />
            {BUDGETS.map(([budget, label]) => {
              const limit = row.peak?.[budget];
              if (limit === undefined) return null;
              return (
                <span
                  key={budget}
                  className={`profile-limit profile-limit-${budget}`}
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
    <li>
      <a href={jobHref(path, peak)}>{`Run ${String(peak.run)} · job ${String(peak.job)}`}</a>
      {` · ${mib(peak.mib)}`}
      {exceeds(peak, "expected") && ` · Over expected budget (${mib(peak.expected ?? 0)})`}
      {props.expectedOnly !== true &&
        exceeds(peak, "maximum") &&
        ` · Memory contract violation (${mib(peak.maximum ?? 0)} maximum)`}
    </li>
  );
}

function JobList(props: {
  readonly id?: string;
  readonly path: readonly string[];
  readonly peaks: readonly Observation[];
  readonly expectedOnly?: boolean | undefined;
}): ReactElement {
  return (
    <ul id={props.id}>
      {props.peaks.map((peak) => (
        <JobItem key={peak.job} path={props.path} peak={peak} expectedOnly={props.expectedOnly} />
      ))}
    </ul>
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
            <a href={jobHref(path, peak)}>
              {`Run ${String(peak.run)} · attempt ${String(peak.attempt)}`}
            </a>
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
      <h1>{`${profile.workflow} / ${profile.name}`}</h1>
      <ProfileCharts path={path} profile={profile} />
      {budgets.length > 0 && (
        <ul>
          {budgets.map(({ field, text }) => (
            <li key={field}>
              <span className={`profile-legend profile-limit-${field}`} aria-hidden="true" />
              {text}
            </li>
          ))}
        </ul>
      )}
      <section id="outliers">
        <h2>Jobs at or above p95</h2>
        <JobList path={path} peaks={bySize.filter((peak) => peak.mib >= p95)} />
      </section>
      <h2>All sampled jobs</h2>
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
      <h2 id={props.id}>{props.title}</h2>
      {props.children ?? <p>No matching jobs.</p>}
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
      <th scope="row">
        <a href={url}>{`${profile.workflow} / ${profile.name}`}</a>
      </th>
      {cells.map(([key, value, target]) => (
        <td key={key}>
          <a href={`${url}#${target}`}>{value}</a>
        </td>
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
        <a href={href(path)}>{path.join("/")}</a>
        {profileKey !== "" && (
          <>
            {" / "}
            <a href={profileHref(path, "")}>Memory profiles</a>
          </>
        )}
      </nav>
      {profile !== undefined ? (
        <ProfilePage path={path} profile={profile} />
      ) : (
        <>
          <h1>Memory profiles</h1>
          {profiles.length === 0 || profileKey !== "" ? (
            <p>No job memory samples retained by Signal for this view.</p>
          ) : (
            <>
              <p>
                Percentiles use one observed peak per job execution. The over-expected share uses
                jobs with a recorded expected budget.
              </p>
              <table className="profile-table">
                <thead>
                  <tr>
                    {PROFILE_COLUMNS.map((label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((entry) => (
                    <ProfileRow key={entry.key} path={path} profile={entry} />
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </>
  );
}
