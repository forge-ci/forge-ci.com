// Fleet memory: an organization's suspensions and OOM kills by local day and host.
import type { ReactElement } from "react";

import type { FleetMemoryGroup } from "../../run-views/fleet-memory";
import type { Incident } from "../../run-views/memory-history";
import { href } from "../../run-views/views";
import { formatDateTime, formatDateTimeTooltip, parseUtcTimestampMs } from "../../time";
import { A, H1, H2, Li, P, Table, Td, Th, Ul } from "../ui/document";

/** Shown while Signal's retained events are replayed. */
export function Loading({ message }: { readonly message: string }): ReactElement {
  return <P>{message}</P>;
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
    return <Li>{time} · Run unavailable</Li>;
  }
  const path = [props.org, repo, String(run)];
  if (typeof job === "number") path.push(String(job));
  const jobLabel = typeof job === "number" ? ` · job ${String(job)}` : "";
  return (
    <Li>
      <A href={href(path, attempt)}>{`${repo} / run ${String(run)}${jobLabel}`}</A> · {time}
    </Li>
  );
}

/** The runs and jobs behind a list of incidents, each with the time it happened. */
export function IncidentSources(props: {
  readonly org: string;
  readonly incidents: readonly Incident[];
}): ReactElement {
  return (
    <Ul>
      {props.incidents.map((incident, index) => (
        // An event without an id can repeat, so the position is part of the key.
        <IncidentSource
          key={`${incident.event.id ?? ""}#${String(index)}`}
          org={props.org}
          incident={incident}
        />
      ))}
    </Ul>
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
        <A href={href([org])}>{org}</A>
      </nav>
      <H1>Fleet memory</H1>
      {groups.length === 0 ? (
        <P>No memory incidents retained by Signal for this organization.</P>
      ) : (
        <>
          <Table className="profile-table">
            <caption>Memory incidents by local day and host</caption>
            <thead>
              <tr>
                {["Local day", "Host", "Suspensions", "OOM kills"].map((title) => (
                  <Th key={title} scope="col">
                    {title}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groups.map((group, index) => (
                <tr key={`${group.day}/${group.host}`}>
                  <Td>{group.day}</Td>
                  <Td>{group.host}</Td>
                  {INCIDENT_KINDS.map(([kind]) => {
                    const count = matching(group, kind).length;
                    return (
                      <Td key={kind}>
                        {count === 0 ? "0" : <A href={`#${sourcesId(index, kind)}`}>{count}</A>}
                      </Td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </Table>
          <section>
            {groups.flatMap((group, index) =>
              INCIDENT_KINDS.flatMap(([kind, title]) => {
                const incidents = matching(group, kind);
                if (incidents.length === 0) return [];
                const id = sourcesId(index, kind);
                return [
                  <H2 key={id} id={id}>{`${title} · ${group.host} · ${group.day}`}</H2>,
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
