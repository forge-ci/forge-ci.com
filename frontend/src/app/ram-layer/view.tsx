// The "RAM layer" tab (forge-ci.com#247): alerts, hosts, jobs and repositories.
import { type ReactElement, useEffect, useState } from "react";

import { fetchValidatedJson } from "../../api-validate";
import { AsyncLoop } from "../../async-runtime";
import { CARD, DANGER_TEXT, EMPTY, EMPTY_FAILED, H2, PILL, SCROLL } from "../ui/dashboard";
import {
  alertText,
  day,
  type RamHost,
  type RamJob,
  type RamLayerSummary,
  ramLayerSchema,
  type RamPart,
  size,
  STATE_LABELS,
  stateDetail,
  type StateKey,
  usedOfGranted,
} from "./model";

const ACTIVE_POLL_MS = 5000;
const IDLE_POLL_MS = 30_000;

const STATE_MARKS: Readonly<Record<StateKey, { readonly icon: string; readonly tone: string }>> = {
  in_ram: { icon: "●", tone: "text-good" },
  near_full: { icon: "▲", tone: "text-warning-ink" },
  spilling: { icon: "◆", tone: "text-danger-ink" },
  bypassed: { icon: "✖", tone: "text-danger-ink" },
  unknown: { icon: "?", tone: "text-ink-muted" },
};

const FILLS: Readonly<Record<StateKey, string>> = {
  in_ram: "bg-series-1",
  near_full: "bg-warning",
  spilling: "bg-danger",
  bypassed: "bg-danger",
  unknown: "bg-axis",
};

const GRID = "grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))]";
const FACTS = "m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[13px]";
const TERM = "text-ink-secondary";
const VALUE = "m-0 text-right tabular-nums";
const NOTE = "m-0 text-[12px] text-ink-secondary";
const HEADING = `${H2} mt-5 mb-2`;

function StatePill({ state }: { readonly state: StateKey }): ReactElement {
  const mark = STATE_MARKS[state];
  return (
    <span className={PILL} data-state={state}>
      <span className={mark.tone} aria-hidden="true">
        {mark.icon}
      </span>
      {STATE_LABELS[state]}
    </span>
  );
}

/** Used of granted. No bar when either is unknown: an empty bar would read as 0. */
function Bar({ part }: { readonly part: RamPart }): ReactElement | null {
  const { used_bytes: used, granted_bytes: granted } = part;
  if (used === null || granted === null || granted <= 0) return null;
  const width = Math.min(100, (used / granted) * 100);
  return (
    <div
      className="h-2 overflow-hidden rounded-full bg-grid"
      role="meter"
      aria-label="RAM layer used"
      aria-valuemin={0}
      aria-valuemax={granted}
      aria-valuenow={Math.min(used, granted)}
      aria-valuetext={usedOfGranted(part)}
    >
      <div
        className={`h-full ${FILLS[part.state ?? "unknown"]}`}
        style={{ width: `${String(width)}%` }}
      />
    </div>
  );
}

function Parts({ job }: { readonly job: RamJob }): ReactElement {
  const parts = [
    ["Build folder", job.build],
    ["HOME", job.home],
    ["Repo cache", job.repo_cache],
  ] as const;
  return (
    <details className="text-[12px]">
      <summary className="cursor-pointer text-ink-secondary">By folder</summary>
      <dl className={`${FACTS} mt-1 text-[12px]`}>
        {parts.map(([label, part]) => (
          <div key={label} className="contents">
            <dt className={TERM}>{label}</dt>
            <dd className={VALUE}>
              {part === null
                ? "unknown"
                : `${STATE_LABELS[part.state ?? "unknown"]}, ${usedOfGranted(part)}, peak ${size(part.peak_bytes)}`}
              {part !== null && stateDetail(part) !== null && <div>{stateDetail(part)}</div>}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function progressText(job: RamJob): string {
  if (job.ended_at !== null) return "Finished";
  return job.current ? "Running" : "No longer reported";
}

function JobCard({ job, label }: { readonly job: RamJob; readonly label: string }): ReactElement {
  const state = job.total.state ?? "unknown";
  const detail = stateDetail(job.total);
  return (
    <li
      className={`${CARD} flex min-w-0 flex-col gap-2`}
      data-ram-job={job.key}
      aria-label={`${job.job_name ?? "Unknown job"} on ${label}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="min-w-0 wrap-anywhere">{job.job_name ?? "Unknown job"}</strong>
        <StatePill state={state} />
      </div>
      <p className={`${NOTE} wrap-anywhere`}>
        {job.repo ?? "unknown repository"} · {label} · {progressText(job)}
      </p>
      <div className="flex justify-between gap-2 text-[13px] tabular-nums">
        <span className={TERM}>RAM used</span>
        <span>{usedOfGranted(job.total)}</span>
      </div>
      <Bar part={job.total} />
      {detail !== null && (
        <p
          className={`m-0 text-[13px] ${state === "spilling" || state === "bypassed" ? DANGER_TEXT : ""}`}
        >
          {detail}
        </p>
      )}
      <dl className={FACTS}>
        <dt className={TERM}>Peak</dt>
        <dd className={VALUE}>{size(job.total.peak_bytes)}</dd>
        <dt className={TERM}>Written to SSD</dt>
        <dd className={VALUE}>{size(job.ssd_written_bytes)}</dd>
        <dt className={TERM}>Written to hard disk</dt>
        <dd className={VALUE}>{size(job.hdd_written_bytes)}</dd>
      </dl>
      <Parts job={job} />
    </li>
  );
}

function known(value: number | null, unit = ""): string {
  return value === null ? "unknown" : `${String(value)}${unit}`;
}

function HostCard({ host }: { readonly host: RamHost }): ReactElement {
  const counts = host.counts;
  const states = ["in_ram", "near_full", "spilling", "bypassed", "unknown"] as const;
  return (
    <li className={`${CARD} flex min-w-0 flex-col gap-2`} aria-label={host.label}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{host.label}</strong>
        {!host.reporting && <StatePill state="unknown" />}
      </div>
      {!host.reporting && <p className={NOTE}>No current report from this host.</p>}
      <dl className={FACTS}>
        {states.map((state) => (
          <div key={state} className="contents">
            <dt className={TERM}>{STATE_LABELS[state]}</dt>
            <dd className={VALUE}>{counts === null ? "unknown" : String(counts[state])}</dd>
          </div>
        ))}
        <dt className={TERM}>Waiting for RAM now</dt>
        <dd className={VALUE}>{known(host.builds_waiting_for_ram)}</dd>
        <dt className={TERM}>Skipped RAM today (target 0)</dt>
        <dd className={VALUE}>{known(host.bypassed_jobs_today)}</dd>
        <dt className={TERM}>…with RAM free</dt>
        <dd className={VALUE}>{known(host.bypassed_with_room_jobs_today)}</dd>
        <dt className={TERM}>SSD written today</dt>
        <dd className={VALUE}>{size(host.ssd_written_today_bytes)}</dd>
        <dt className={TERM}>SSD rated life used</dt>
        <dd className={VALUE}>{known(host.ssd_life_used_pct, "%")}</dd>
      </dl>
      {host.omitted_jobs > 0 && (
        <p className={NOTE}>{String(host.omitted_jobs)} more jobs were not sent.</p>
      )}
      {host.days.length > 0 && (
        <table className="w-full text-[12px] tabular-nums">
          <caption className="text-left text-ink-secondary">SSD trend by day</caption>
          <thead>
            <tr className="text-ink-secondary">
              <th className="text-left font-normal">Day</th>
              <th className="text-right font-normal">Written</th>
              <th className="text-right font-normal">Life used</th>
            </tr>
          </thead>
          <tbody>
            {host.days.slice(-7).map((entry) => (
              <tr key={entry.day_started_at}>
                <td>{day(entry.day_started_at)}</td>
                <td className="text-right">{size(entry.ssd_written_bytes)}</td>
                <td className="text-right">{known(entry.ssd_life_used_pct, "%")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

function Repos({ repos }: { readonly repos: RamLayerSummary["repos"] }): ReactElement {
  if (repos.length === 0) return <p className={EMPTY}>No repository has a record yet.</p>;
  return (
    <div className={`${CARD} ${SCROLL}`}>
      <table className="w-full text-[13px] tabular-nums" aria-label="RAM layer by repository">
        <thead>
          <tr className="text-ink-secondary">
            <th className="text-left font-normal">Repository</th>
            <th className="ps-3 text-right font-normal">Typical peak</th>
            <th className="ps-3 text-right font-normal">Jobs that spilled</th>
          </tr>
        </thead>
        <tbody>
          {repos.map((repo) => (
            <tr key={repo.repo}>
              <td className="py-1 wrap-anywhere">{repo.repo}</td>
              <td className="ps-3 text-right">{size(repo.typical_peak_bytes)}</td>
              <td className="ps-3 text-right">
                {repo.spill_known_jobs === 0
                  ? "unknown"
                  : `${String(repo.spilled_jobs)} of ${String(repo.spill_known_jobs)}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Summary({ data }: { readonly data: RamLayerSummary }): ReactElement {
  const labels = new Map(data.hosts.map((host) => [host.host, host.label]));
  const label = (id: string): string => labels.get(id) ?? id;
  return (
    <>
      {data.alerts.length > 0 && (
        <ul
          className="m-0 mb-3 list-none rounded-[10px] border border-danger bg-surface p-3"
          aria-label="RAM layer alerts"
        >
          {data.alerts.map((alert) => (
            <li key={`${alert.kind}:${alert.host}`} className={DANGER_TEXT} data-alert={alert.kind}>
              <span aria-hidden="true">✖ </span>
              {alertText(alert, label(alert.host))}
            </li>
          ))}
        </ul>
      )}
      <h2 className={`${H2} mb-2`}>Hosts</h2>
      <ul className={`${GRID} m-0 list-none p-0`} aria-label="RAM layer by host">
        {data.hosts.map((host) => (
          <HostCard key={host.host} host={host} />
        ))}
      </ul>
      <h2 className={HEADING}>Jobs</h2>
      {data.jobs.length === 0 ? (
        <p className={EMPTY}>No job has reported its RAM layer yet, so nothing is known.</p>
      ) : (
        <ul className={`${GRID} m-0 list-none p-0`} aria-label="RAM layer by job">
          {data.jobs.map((job) => (
            <JobCard key={`${job.host}/${job.key}`} job={job} label={label(job.host)} />
          ))}
        </ul>
      )}
      <h2 className={HEADING}>Repositories</h2>
      <Repos repos={data.repos} />
    </>
  );
}

export interface RamLayerProps {
  /** Whether the tab is on screen: it is polled slower when it is not. */
  readonly isActive: () => boolean;
  readonly onAlerts: (count: number) => void;
}

export function RamLayerPanel({ isActive, onAlerts }: RamLayerProps): ReactElement {
  const [data, setData] = useState<RamLayerSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // Off screen the first request waits: it only feeds the tab's alert count.
    let fetchedAt = isActive() ? 0 : Date.now();
    const loop = new AsyncLoop({
      intervalMs: 1000,
      immediate: true,
      run: async (signal): Promise<void> => {
        const due = isActive() ? ACTIVE_POLL_MS : IDLE_POLL_MS;
        if (Date.now() - fetchedAt < due) return;
        fetchedAt = Date.now();
        const next = await fetchValidatedJson("/api/ram-layer", ramLayerSchema, { signal });
        setData(next);
        setFailed(false);
        onAlerts(next.alerts.length);
      },
      onError: (): void => {
        setFailed(true);
      },
    });
    return (): void => {
      loop.dispose();
    };
  }, [isActive, onAlerts]);

  return (
    <div data-ui="ram-layer">
      {failed && <p className={EMPTY_FAILED}>The RAM layer data could not be loaded.</p>}
      {data === null ? (
        !failed && <p className={EMPTY}>Loading the RAM layer…</p>
      ) : (
        <Summary data={data} />
      )}
    </div>
  );
}
