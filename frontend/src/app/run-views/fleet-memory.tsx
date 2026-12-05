// Fleet memory: an organization's suspensions and OOM kills by local day and host.
import type { ReactElement } from "react";

import type { FleetMemoryGroup } from "../../run-views/fleet-memory";
import type { Incident } from "../../run-views/memory-history";
import { href } from "../../run-views/views";
import { formatDateTime, formatDateTimeTooltip, parseUtcTimestampMs } from "../../time";

/** Shown while Signal's retained events are replayed. */
export function Loading({ message }: { readonly message: string }): ReactElement {
  return <p>{message}</p>;
}

function IncidentSource(props: {
  readonly org: string;
  readonly incident: Incident;
}): ReactElement {
  const { event } = props.incident;
  const { repo, run_id: run, run_attempt: attempt, job_id: job } = event;
  const ms = parseUtcTimestampMs(event.ts);
  const time = (
    <time dateTime={event.ts} title={ms === null ? undefined : formatDateTimeTooltip(ms)}>
      {ms === null ? (event.ts ?? "") : formatDateTime(ms)}
    </time>
  );
  if (
    typeof repo !== "string" ||
    repo === "" ||
    typeof run !== "number" ||
    typeof attempt !== "number"
  ) {
    return <li>{time} · Run unavailable</li>;
  }
  const path = [props.org, repo, String(run)];
  if (typeof job === "number") path.push(String(job));
  const jobLabel = typeof job === "number" ? ` · job ${String(job)}` : "";
  return (
    <li>
      <a href={href(path, attempt)}>{`${repo} / run ${String(run)}${jobLabel}`}</a> · {time}
    </li>
  );
}

/** The runs and jobs behind a list of incidents, each with the time it happened. */
export function IncidentSources(props: {
  readonly org: string;
  readonly incidents: readonly Incident[];
}): ReactElement {
  return (
    <ul>
      {props.incidents.map((incident, index) => (
        // An event without an id can repeat, so the position is part of the key.
        <IncidentSource
          key={`${incident.event.id ?? ""}#${String(index)}`}
          org={props.org}
          incident={incident}
        />
      ))}
    </ul>
  );
}

const INCIDENT_KINDS = [
  ["suspension", "Suspensions"],
  ["oom", "OOM kills"],
] as const;

export interface FleetMemoryProps {
  readonly org: string;
  /** Newest day first, then by host. */
  readonly groups: readonly FleetMemoryGroup[];
}

export function FleetMemory({ org, groups }: FleetMemoryProps): ReactElement {
  // A count links to the list of its incidents, which is found by this id.
  const sourcesId = (index: number, kind: Incident["kind"]): string =>
    `fleet-${String(index)}-${kind}`;
  const matching = (group: FleetMemoryGroup, kind: Incident["kind"]): Incident[] =>
    group.incidents.filter((incident) => incident.kind === kind);
  return (
    <>
      <nav aria-label="Breadcrumb">
        <a href={href([org])}>{org}</a>
      </nav>
      <h1>Fleet memory</h1>
      {groups.length === 0 ? (
        <p>No memory incidents retained by Signal for this organization.</p>
      ) : (
        <>
          <table className="profile-table">
            <caption>Memory incidents by local day and host</caption>
            <thead>
              <tr>
                {["Local day", "Host", "Suspensions", "OOM kills"].map((title) => (
                  <th key={title} scope="col">
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groups.map((group, index) => (
                <tr key={`${group.day}/${group.host}`}>
                  <td>{group.day}</td>
                  <td>{group.host}</td>
                  {INCIDENT_KINDS.map(([kind]) => {
                    const count = matching(group, kind).length;
                    return (
                      <td key={kind}>
                        {count === 0 ? "0" : <a href={`#${sourcesId(index, kind)}`}>{count}</a>}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <section>
            {groups.flatMap((group, index) =>
              INCIDENT_KINDS.flatMap(([kind, title]) => {
                const incidents = matching(group, kind);
                if (incidents.length === 0) return [];
                const id = sourcesId(index, kind);
                return [
                  <h2 key={id} id={id}>{`${title} · ${group.host} · ${group.day}`}</h2>,
                  <IncidentSources key={`${id}-sources`} org={org} incidents={incidents} />,
                ];
              }),
            )}
          </section>
        </>
      )}
    </>
  );
}
