import { memoryIncident, readMemoryHistory, type Incident, type Load } from "./memory-history";

/** The memory incidents of one host on one local day. */
export interface FleetMemoryGroup {
  readonly host: string;
  readonly day: string;
  readonly incidents: Incident[];
}

/** Replay the retained events of `org` into groups, newest day first, then by host. */
export async function loadFleetMemory(org: string, load: Load): Promise<FleetMemoryGroup[]> {
  const groups = new Map<string, FleetMemoryGroup>();
  await readMemoryHistory(org, load, (event) => {
    const incident = memoryIncident(event);
    if (!incident) return;
    const host = event.host ?? "Unknown host";
    const key = JSON.stringify([incident.day, host]);
    const group = groups.get(key) ?? { host, day: incident.day, incidents: [] };
    group.incidents.push(incident);
    groups.set(key, group);
  });
  return [...groups.values()].sort(
    (a, b) => b.day.localeCompare(a.day) || a.host.localeCompare(b.host),
  );
}
