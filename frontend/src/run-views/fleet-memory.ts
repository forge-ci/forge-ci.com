import {
  incidentSources,
  memoryIncident,
  readMemoryHistory,
  type Incident,
  type Load,
} from "./memory-history";
import { element, href, link } from "./views";

export async function showFleetMemory(root: HTMLElement, org: string, load: Load): Promise<void> {
  root.replaceChildren(element("p", "Loading retained Signal memory incidents…"));
  const groups = new Map<string, { host: string; day: string; incidents: Incident[] }>();
  await readMemoryHistory(org, load, (event) => {
    const incident = memoryIncident(event);
    if (!incident) return;
    const host = event.host ?? "Unknown host";
    const key = JSON.stringify([incident.day, host]);
    const group = groups.get(key) ?? { host, day: incident.day, incidents: [] };
    group.incidents.push(incident);
    groups.set(key, group);
  });
  const nav = element("nav");
  nav.setAttribute("aria-label", "Breadcrumb");
  nav.append(link(org, href([org])));
  root.replaceChildren(nav, element("h1", "Fleet memory"));
  if (!groups.size) {
    root.append(element("p", "No memory incidents retained by Signal for this organization."));
    return;
  }
  const table = element("table");
  table.className = "profile-table";
  table.createCaption().textContent = "Memory incidents by local day and host";
  const headings = table.createTHead().insertRow();
  for (const title of ["Local day", "Host", "Suspensions", "OOM kills"]) {
    const heading = element("th", title);
    heading.scope = "col";
    headings.append(heading);
  }
  const sources = element("section");
  const body = table.createTBody();
  const sorted = [...groups.values()].sort(
    (a, b) => b.day.localeCompare(a.day) || a.host.localeCompare(b.host),
  );
  for (const [index, { host, day, incidents }] of sorted.entries()) {
    const row = body.insertRow();
    row.insertCell().textContent = day;
    row.insertCell().textContent = host;
    for (const [kind, title] of [
      ["suspension", "Suspensions"],
      ["oom", "OOM kills"],
    ] as const) {
      const matching = incidents.filter((incident) => incident.kind === kind);
      const cell = row.insertCell();
      if (!matching.length) {
        cell.textContent = "0";
        continue;
      }
      const id = `fleet-${String(index)}-${kind}`;
      const heading = element("h2", `${title} · ${host} · ${day}`);
      heading.id = id;
      sources.append(heading, incidentSources(org, matching));
      cell.append(link(String(matching.length), `#${id}`));
    }
  }
  root.append(table, sources);
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}
