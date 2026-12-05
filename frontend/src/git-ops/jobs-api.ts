import { parseStreamVersion, type StreamVersion } from "../api";
import { isStaleResponse } from "../app/stream/version";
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

export const isStaleJobsFeed = isStaleResponse;
