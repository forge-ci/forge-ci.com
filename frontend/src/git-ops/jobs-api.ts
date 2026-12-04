import { parseStreamVersion, type StreamVersion } from "../api";
import { readResponseJsonValidated } from "../api-validate";
import { fetchWithTimeout } from "../async-runtime";
import { JobsFeedSchema, type JobsFeed } from "./schemas";

export async function fetchJobsFeed(
  query: URLSearchParams,
  signal: AbortSignal,
): Promise<{ data: JobsFeed; served: StreamVersion | null }> {
  const response = await fetchWithTimeout(`/api/git-ops/jobs?${query.toString()}`, { signal });
  if (!response.ok) throw new Error(`/api/git-ops/jobs: HTTP ${String(response.status)}`);
  const data = await readResponseJsonValidated(response, JobsFeedSchema, "/api/git-ops/jobs");
  return { data, served: parseStreamVersion(response.headers.get("X-Forge-Stream-Version")) };
}

export function isStaleJobsFeed(
  served: StreamVersion | null,
  announced: StreamVersion | null,
  rendered: StreamVersion | null,
): boolean {
  return (
    served !== null &&
    ((announced !== null &&
      (served.epoch !== announced.epoch || served.sequence < announced.sequence)) ||
      (rendered?.epoch === served.epoch && served.sequence < rendered.sequence))
  );
}
