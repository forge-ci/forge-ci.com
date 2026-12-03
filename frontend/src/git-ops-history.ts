import { duration } from "./format";
import { node, table } from "./git-ops-dom";
import { formatClock, formatDateTimeTooltip, fromUnixSeconds } from "./time";

interface Job {
  readonly id: number;
  readonly run_id: number;
  readonly attempt: number;
  readonly workflow: string | null;
  readonly title: string;
  readonly branch: string | null;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly runner: string | null;
  readonly placement: string;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly completed_at: number | null;
  readonly steps: readonly (readonly [string, string, string | null])[];
}

interface Repository {
  readonly name: string;
  readonly observed_at: number | null;
  readonly partial: boolean;
  readonly jobs: readonly Job[];
}

interface Snapshot {
  readonly observed_at: number;
  readonly repositories: readonly Repository[];
}

interface RunnerEvent {
  readonly host: string;
  readonly runner: string;
  readonly job: string;
  readonly phase: string;
  readonly result: string | null;
  readonly observed_at: number;
}

interface Feed {
  readonly actions: Snapshot | null;
  readonly runner_events: readonly RunnerEvent[];
}

const running = (job: Job): boolean => job.status === "in_progress";
const waiting = (job: Job): boolean => job.status !== "completed" && !running(job);
const failed = (job: Job): boolean =>
  job.conclusion === "failure" || job.conclusion === "timed_out";
const lastDay = (job: Job): boolean =>
  job.completed_at !== null && Date.now() / 1000 - job.completed_at <= 86400;

function percentile(numbers: number[], fraction: number): string {
  numbers.sort((a, b) => a - b);
  const result = numbers[Math.ceil(numbers.length * fraction) - 1];
  return result === undefined ? "—" : duration(result);
}

export interface GitOpsHistoryHandle {
  notify(): void;
}

export function mountGitOpsHistory(root: HTMLElement): GitOpsHistoryHandle {
  const repositories = node("div");
  const events = node("div");
  const status = node("p", "Loading GitOps history…");
  root.append(
    status,
    node("h3", "Repository metrics"),
    repositories,
    node("h3", "Runner event history"),
    events,
  );
  let loaded = false;

  async function refresh(): Promise<void> {
    const response = await fetch("/api/git-ops");
    if (!response.ok) throw new Error(String(response.status));
    const feed = (await response.json()) as Feed;
    const repositoryRows = feed.actions?.repositories ?? [];
    const fresh = repositoryRows.filter(
      (repo) => repo.observed_at !== null && Date.now() / 1000 - repo.observed_at <= 360,
    );
    status.textContent =
      "Recent history samples up to 12 completed workflow runs per repository in the last 24 hours.";
    repositories.replaceChildren(
      table(
        [
          "Repository",
          "Running",
          "Waiting",
          "Dell",
          "Completed",
          "Failed",
          "p95 runtime",
          "Coverage",
        ],
        repositoryRows.map((repo) => {
          const active = repo.jobs.filter(running);
          const completed = repo.jobs.filter(lastDay);
          const durations = completed.flatMap((j) =>
            j.started_at === null || j.completed_at === null
              ? []
              : [Math.max(0, j.completed_at - j.started_at)],
          );
          const link = node("a", repo.name);
          link.href = `https://github.com/${repo.name}/actions`;
          return [
            link,
            String(active.length),
            String(repo.jobs.filter(waiting).length),
            String(active.filter((j) => j.placement === "Dell").length),
            String(completed.length),
            String(completed.filter(failed).length),
            percentile(durations, 0.95),
            !fresh.includes(repo)
              ? "Stale or unavailable"
              : repo.partial
                ? "Capped or incomplete"
                : "Current",
          ];
        }),
      ),
    );
    const lifecycle = feed.runner_events;
    function eventRepository(event: RunnerEvent): string {
      const runner = `${event.host}-${event.runner.replace("-runner-", "-")}`;
      const candidates = repositoryRows.flatMap((repo) =>
        repo.jobs.flatMap((job) => {
          const time = event.phase === "started" ? job.started_at : job.completed_at;
          if (job.runner !== runner || job.name !== event.job || time === null) return [];
          return [{ name: repo.name, distance: Math.abs(event.observed_at - time) }];
        }),
      );
      candidates.sort((a, b) => a.distance - b.distance);
      const match = candidates[0];
      return match !== undefined && match.distance <= 300 ? match.name : "—";
    }
    events.replaceChildren(
      lifecycle.length === 0
        ? node("p", "Waiting for lifecycle events from the runners.")
        : table(
            ["Time", "Repository", "Host", "Runner", "Job", "Event"],
            lifecycle.slice(0, 30).map((event) => {
              const observedMs = fromUnixSeconds(event.observed_at);
              const timeEl = node("span", formatClock(observedMs));
              timeEl.title = formatDateTimeTooltip(observedMs);
              return [
                timeEl,
                eventRepository(event),
                event.host,
                event.runner,
                event.job,
                event.result === null ? event.phase : `${event.phase} · ${event.result}`,
              ];
            }),
          ),
    );
  }

  function update(): void {
    if (root.hasAttribute("hidden")) return;
    loaded = true;
    void refresh().catch(() => {
      status.textContent = "GitOps history could not be refreshed.";
    });
  }

  new MutationObserver(update).observe(root, { attributeFilter: ["hidden"] });
  const onVisibilityChange = (): void => {
    if (!root.isConnected) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (loaded && document.visibilityState === "visible") update();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  let sseDebounce: number | undefined;
  const pollTimer = window.setInterval(() => {
    if (!root.isConnected) {
      window.clearInterval(pollTimer);
      window.clearTimeout(sseDebounce);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (loaded && document.visibilityState === "visible") update();
  }, 30000);
  return {
    notify(): void {
      if (
        !root.isConnected ||
        root.hasAttribute("hidden") ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      window.clearTimeout(sseDebounce);
      sseDebounce = window.setTimeout(() => {
        sseDebounce = undefined;
        update();
      }, 250);
    },
  };
}
