import * as v from "valibot";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import "../app/styles/document.css";
import { readResponseJsonValidated } from "../api-validate";
import { AsyncLoop, FrameCoalescer, SingleFlightTask, fetchWithTimeout } from "../async-runtime";
import { readLogs, watchJob } from "./feed";
import type { ReactElement } from "react";

import { type Island, mountIsland } from "../app/island";
import {
  type DiagnosticRow,
  JobActivity,
  OrgActivity,
  type StepLink,
} from "../app/run-views/activity";
import { Organizations, renderView, StartError } from "../app/run-views/snapshot-view";
import {
  artifactTransferKey,
  parseArtifactTransferLine,
  type ArtifactTransfer,
} from "./artifact-transfers";
import { diagnosticRow, withDiagnostic } from "./diagnostics";
import { logPanel } from "../app/run-views/log-panel";
import { FleetMemory, Loading } from "../app/run-views/fleet-memory";
import { MemoryProfiles } from "../app/run-views/memory-profiles";
import { loadFleetMemory } from "./fleet-memory";
import { loadProfiles } from "./memory-profiles";
import { qs } from "../git-ops-dom";
import { href, isNewerProjection, loadView, replaceLiveView } from "./views";

const RUN_LIMITS = Object.freeze({
  maxChartSamples: 5_000,
  maxTransfers: 5_000,
  maxSteps: 2_000,
} as const);

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

const root = qs(document, "#view", HTMLElement);
if (!root) throw new Error("Missing run explorer");

/** Add an empty container for an island at the end of `parent`. */
function addHost(parent: HTMLElement): HTMLElement {
  const host = document.createElement("div");
  parent.append(host);
  return host;
}

/** Replace everything in `parent` with one empty container for an island. */
function onlyHost(parent: HTMLElement): HTMLElement {
  parent.replaceChildren();
  return addHost(parent);
}

let page: Island<never> | undefined;

/** Show `View` as the only content of `parent`, in place of the page shown before. */
function showPage<Props extends object>(
  parent: HTMLElement,
  View: (props: Props) => ReactElement,
  props: Props,
): Island<Props> {
  page?.unmount();
  const island = mountIsland(onlyHost(parent), View);
  page = island;
  island.render(props);
  return island;
}

function scrollToHash(): void {
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}
document.querySelector("#viewer-logout")?.addEventListener("click", () => {
  void fetchWithTimeout("/viewer/logout", { method: "POST" })
    .then((response) => {
      if (response.ok) location.assign("/");
    })
    .catch(() => undefined);
});

async function organizations(main: HTMLElement): Promise<void> {
  const response = await fetchWithTimeout("/api/run-views/orgs");
  if (response.status === 401) {
    location.assign("/viewer/login");
    return;
  }
  if (!response.ok) throw new Error("Unable to load your organizations.");
  const orgs = await readResponseJsonValidated(
    response,
    v.array(v.string()),
    "/api/run-views/orgs",
  );
  const view = showPage(main, Organizations, { orgs, operator: false });
  const access = await fetchWithTimeout("/api/operator/access").catch(() => null);
  if (access?.ok === true) view.render({ orgs, operator: true });
}

const gapNotice = "Signal could not replay part of the feed. Activity may have gaps.";
let pageHidden = false;

async function start(main: HTMLElement): Promise<void> {
  const path = location.pathname.split("/").slice(2).filter(Boolean).map(decodeURIComponent);
  const query = new URLSearchParams(location.search);
  const [org] = path;
  if (org === undefined) {
    await organizations(main);
    return;
  }
  const abort = new AbortController();
  const disposables: (() => void)[] = [];
  const cleanup = (): void => {
    pageHidden = true;
    abort.abort();
    for (const dispose of disposables) dispose();
    disposables.length = 0;
  };
  window.addEventListener("pagehide", cleanup, { once: true });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });

  const createLoader =
    (signal: AbortSignal): ((resource: string) => Promise<Response>) =>
    async (resource: string): Promise<Response> => {
      const response = await fetchWithTimeout(
        `/api/run-views/${encodeURIComponent(org)}${resource}`,
        { signal },
      );
      if (response.status === 401) location.assign("/viewer/login");
      return response;
    };
  const loadWithSignIn = createLoader(abort.signal);

  const refreshTask = new SingleFlightTask<Awaited<ReturnType<typeof loadView>>>();
  disposables.push(() => {
    refreshTask.dispose();
  });

  showPage(main, Loading, { message: "Loading Signal snapshot…" });
  const refresh = (): Promise<Awaited<ReturnType<typeof loadView>> | undefined> =>
    refreshTask.run(
      (taskSignal) => loadView(path, createLoader(taskSignal), query),
      "abort-previous",
    );
  const view = await refresh();
  if (view === undefined || abort.signal.aborted) return;
  page?.unmount();
  page = undefined;
  const snapshot = onlyHost(main);
  renderView(snapshot, view);
  const profile = query.get("profile");
  if (view.kind === "repo" && profile !== null) {
    showPage(main, Loading, { message: "Loading retained Signal memory samples…" });
    const profiles = await loadProfiles(path, loadWithSignIn);
    showPage(main, MemoryProfiles, { path, profiles, profileKey: profile });
    scrollToHash();
    return;
  }
  if (view.kind === "org" && query.has("memory")) {
    showPage(main, Loading, { message: "Loading retained Signal memory incidents…" });
    const groups = await loadFleetMemory(org, loadWithSignIn);
    showPage(main, FleetMemory, { org, groups });
    scrollToHash();
    return;
  }
  const liveQuery = new URLSearchParams();
  const after = query.get("after");
  if (view.kind === "org") {
    liveQuery.set("snapshot", `orgs/${org}/repos`);
    if (after !== null) liveQuery.set("after", after);
  } else if (view.kind === "job") {
    liveQuery.set("snapshot", `jobs/${String(view.job.id)}`);
  }
  const url = `/api/run-views/${encodeURIComponent(org)}/events?${liveQuery.toString()}`;
  let liveView = view;
  const replace = (fresh: typeof view): void => {
    if (abort.signal.aborted || !isNewerProjection(fresh.seq, liveView.seq)) return;
    liveView = fresh;
    if (fresh.kind !== "job" || fresh.step === undefined) renderView(snapshot, fresh);
  };
  const onSnapshot = (payload: string): void => {
    replace(replaceLiveView(liveView, payload));
  };
  let rows: readonly DiagnosticRow[] = [];
  let notice = "";
  let renderActivity = (): void => undefined;
  /** Load the projection again after a gap; a failure is added to the notice. */
  const refreshProjection = (): void => {
    void refresh()
      .then((fresh) => {
        if (fresh !== undefined) replace(fresh);
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted || isAbortError(error)) return;
        notice = `${notice} ${String(error)}`;
        renderActivity();
      });
  };
  const reportGap = (): void => {
    notice = gapNotice;
    renderActivity();
    refreshProjection();
  };
  const activity = addHost(main);
  if (view.kind === "org") {
    const activityView = mountIsland(activity, OrgActivity);
    renderActivity = (): void => {
      activityView.render({ rows, notice });
    };
    renderActivity();
    await watchJob(url, undefined, {
      signal: abort.signal,
      onSnapshot,
      onDiagnostic: (event) => {
        const row = diagnosticRow(event);
        if (row === undefined) return;
        rows = withDiagnostic(rows, row);
        renderActivity();
      },
      onResync: reportGap,
    });
    return;
  }
  if (view.kind !== "job") return;

  const onJobPage = view.step === undefined;
  const activityView = mountIsland(activity, JobActivity);
  let connection = "Connecting to Signal…";
  let memorySummary = "No memory samples observed.";
  let transfers: readonly ArtifactTransfer[] = [];
  let stepLinks: readonly StepLink[] = [];
  let chartHost: HTMLElement | null = null;
  const setChartHost = (host: HTMLElement | null): void => {
    chartHost = host;
  };
  renderActivity = (): void => {
    activityView.render({
      diagnostics: onJobPage ? rows : null,
      transfers,
      connection,
      notice,
      timeline: onJobPage ? { memorySummary, steps: stepLinks } : null,
      onChartHost: setChartHost,
    });
  };
  const seenTransfers = new Map<string, ArtifactTransfer>();
  const recordTransferEntry = (item: ArtifactTransfer): boolean => {
    const key = artifactTransferKey(item);
    if (seenTransfers.has(key)) return false;
    if (seenTransfers.size >= RUN_LIMITS.maxTransfers) {
      const oldest = seenTransfers.keys().next().value;
      if (oldest !== undefined) seenTransfers.delete(oldest);
    }
    seenTransfers.set(key, item);
    return true;
  };
  for (const existing of view.job.artifact_transfers ?? []) {
    recordTransferEntry(existing);
  }
  const recordTransfers = (items: readonly ArtifactTransfer[]): void => {
    let added = false;
    for (const item of items) {
      if (recordTransferEntry(item)) added = true;
    }
    if (added) {
      transfers = [...seenTransfers.values()];
      renderActivity();
    }
  };
  renderActivity();
  const steps = new Map<number, StepLink>();
  const live = logPanel(
    main,
    view.step === undefined ? "Live job logs" : "Live step logs",
    "Waiting for log events.",
  );
  const stored = logPanel(main, "Stored job logs", "No stored output yet.", { withNote: true });

  let offset = 0;
  let eof = false;
  let logLoop: AsyncLoop | undefined;
  const stopLogLoop = (): void => {
    logLoop?.dispose();
    logLoop = undefined;
  };
  const pull = async (signal: AbortSignal): Promise<void> => {
    if (eof || isAborted(signal) || isAborted(abort.signal)) {
      if (eof) stopLogLoop();
      return;
    }
    const loader = createLoader(signal);
    try {
      for (;;) {
        if (isAborted(signal) || isAborted(abort.signal)) return;
        const page = await readLogs(loader, view.job.id, offset, stored.append);
        if (page.artifact_transfers !== undefined && page.artifact_transfers.length > 0) {
          recordTransfers(page.artifact_transfers);
        }
        eof = page.eof;
        const advanced = page.next > offset;
        if (advanced) offset = page.next;
        if (eof) {
          stopLogLoop();
          break;
        }
        if (!advanced) break;
      }
      stored.setNote("");
    } catch (error) {
      if (isAborted(signal) || isAborted(abort.signal) || isAbortError(error)) return;
      stored.setNote(String(error));
    }
  };
  const startLogLoop = (): void => {
    if (abort.signal.aborted || eof || logLoop !== undefined) return;
    logLoop = new AsyncLoop({
      intervalMs: 4000,
      immediate: true,
      run: pull,
    });
  };
  startLogLoop();

  const samples = new Map<number, number>();
  let samplesSorted = true;
  let lastSampleSec = Number.NEGATIVE_INFINITY;
  let chart: uPlot | undefined;
  const chartDraw = new FrameCoalescer();

  disposables.push(() => {
    stopLogLoop();
    live.dispose();
    stored.dispose();
    chartDraw.dispose();
    chart?.destroy();
    chart = undefined;
    activityView.unmount();
  });

  const connect = (): Promise<void> =>
    watchJob(url, view.job.id, {
      onDiagnostic: (event) => {
        const row = onJobPage ? diagnosticRow(event) : undefined;
        if (row !== undefined) {
          rows = withDiagnostic(rows, row);
          renderActivity();
        }
        if (
          isNewerProjection(event.id, liveView.seq) &&
          (event.kind === "job.queued" ||
            event.kind === "job.assigned" ||
            event.kind === "job.started" ||
            event.kind === "job.completed")
        ) {
          refreshProjection();
        }
      },
      signal: abort.signal,
      onSnapshot,
      onConnect: () => {
        connection = "Connected to Signal";
        renderActivity();
      },
      onError: () => {
        connection = "Signal connection interrupted. Reconnecting…";
        renderActivity();
      },
      onResync: () => {
        reportGap();
        eof = false;
        if (logLoop === undefined) startLogLoop();
        else logLoop.trigger();
      },
      onStep: (step) => {
        if (view.step === step.number) {
          renderView(snapshot, liveView, `${step.name} · ${step.conclusion ?? step.status}`);
        }
        if (!steps.has(step.number) && steps.size >= RUN_LIMITS.maxSteps) {
          const oldest = steps.keys().next().value;
          if (oldest !== undefined) steps.delete(oldest);
        }
        steps.set(step.number, {
          number: step.number,
          label: `${String(step.number)}. ${step.name} · ${step.conclusion ?? step.status}`,
          url: href([...path, String(step.number)], view.job.run_attempt),
        });
        stepLinks = [...steps.values()];
        renderActivity();
      },
      onLine: (step, line) => {
        const parsedTransfer = parseArtifactTransferLine(line);
        if (parsedTransfer !== null) recordTransfers([parsedTransfer]);
        if (view.step === undefined || view.step === step)
          live.append(line.endsWith("\n") ? line : `${line}\n`);
      },
      onMemory: (time, mib) => {
        if (view.step !== undefined || !Number.isFinite(time) || !Number.isFinite(mib)) return;
        const sec = time / 1000;
        const existed = samples.has(sec);
        if (!existed && sec < lastSampleSec) {
          samplesSorted = false;
        }
        if (!existed && sec > lastSampleSec) {
          lastSampleSec = sec;
        }
        samples.set(sec, mib);
        if (samples.size > RUN_LIMITS.maxChartSamples) {
          if (samplesSorted) {
            const oldest = samples.keys().next().value;
            if (oldest !== undefined) samples.delete(oldest);
          } else {
            const sortedEntries = [...samples.entries()].sort((a, b) => a[0] - b[0]);
            samples.clear();
            const kept = sortedEntries.slice(sortedEntries.length - RUN_LIMITS.maxChartSamples);
            for (const [k, val] of kept) samples.set(k, val);
            lastSampleSec = kept.at(-1)?.[0] ?? Number.NEGATIVE_INFINITY;
            samplesSorted = true;
          }
        }
        chartDraw.schedule(() => {
          if (abort.signal.aborted) return;
          let times: number[];
          let rss: number[];
          if (samplesSorted) {
            times = [...samples.keys()];
            rss = [...samples.values()];
          } else {
            const sortedEntries = [...samples.entries()].sort((a, b) => a[0] - b[0]);
            samples.clear();
            for (const [k, val] of sortedEntries) samples.set(k, val);
            lastSampleSec = sortedEntries.at(-1)?.[0] ?? Number.NEGATIVE_INFINITY;
            samplesSorted = true;
            times = sortedEntries.map(([k]) => k);
            rss = sortedEntries.map(([, val]) => val);
          }
          const data: uPlot.AlignedData = [times, rss];
          memorySummary = `Memory use, MiB · latest ${rss.at(-1)?.toFixed(1) ?? "—"}`;
          renderActivity();
          if (chartHost === null) return;
          if (chart) chart.setData(data);
          else
            chart = new uPlot(
              {
                width: Math.max(280, Math.min(900, chartHost.clientWidth)),
                height: 240,
                series: [{}, { label: "Memory (MiB)", stroke: "#a9d3ff", points: { show: true } }],
                axes: [{ stroke: "#a9b5c8" }, { stroke: "#a9b5c8" }],
              },
              data,
              chartHost,
            );
        });
      },
    });
  await connect();
}

void start(root).catch((error: unknown) => {
  if (pageHidden) return;
  showPage(root, StartError, {
    message: error instanceof Error ? error.message : "Unable to open the run explorer.",
    retryUrl: location.href,
  });
});
