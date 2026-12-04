import * as v from "valibot";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import "./style.css";
import { readResponseJsonValidated } from "../api-validate";
import { AsyncLoop, FrameCoalescer, SingleFlightTask, fetchWithTimeout } from "../async-runtime";
import { readLogs, watchJob } from "./feed";
import {
  artifactTransferKey,
  parseArtifactTransferLine,
  renderArtifactTransfers,
  type ArtifactTransfer,
} from "./artifact-transfers";
import { diagnostics } from "./diagnostics";
import { logPanel } from "./log-panel";
import { showFleetMemory } from "./fleet-memory";
import { loadProfiles, renderProfiles } from "./memory-profiles";
import { qs } from "../git-ops-dom";
import {
  element,
  href,
  isNewerProjection,
  link,
  loadView,
  renderView,
  replaceLiveView,
} from "./views";

const MAX_CHART_SAMPLES = 5_000;
const MAX_TRANSFERS = 5_000;
const MAX_STEPS = 2_000;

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
  const list = element("ul");
  for (const org of orgs) {
    const item = element("li");
    item.append(link(org, href([org])));
    list.append(item);
  }
  main.replaceChildren(element("h1", "Your organizations"), list);
  const access = await fetchWithTimeout("/api/operator/access").catch(() => null);
  if (access?.ok === true) main.append(link("Fleet policy and routing overrides", "/v2/operator"));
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

  main.replaceChildren(element("p", "Loading Signal snapshot…"));
  const refresh = (): Promise<Awaited<ReturnType<typeof loadView>> | undefined> =>
    refreshTask.run(
      (taskSignal) => loadView(path, createLoader(taskSignal), query),
      "abort-previous",
    );
  const view = await refresh();
  if (view === undefined || abort.signal.aborted) return;
  const snapshot = element("div");
  main.replaceChildren(snapshot);
  renderView(snapshot, view);
  const profile = query.get("profile");
  if (view.kind === "repo" && profile !== null) {
    main.replaceChildren(element("p", "Loading retained Signal memory samples…"));
    renderProfiles(main, path, await loadProfiles(path, loadWithSignIn), profile);
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    return;
  }
  if (view.kind === "org" && query.has("memory")) {
    await showFleetMemory(main, org, loadWithSignIn);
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
  const refreshProjection = (notice: HTMLElement): void => {
    void refresh()
      .then((fresh) => {
        if (fresh !== undefined) replace(fresh);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted && !isAbortError(error)) notice.append(" ", String(error));
      });
  };
  if (view.kind === "org") {
    const report = diagnostics(main, "Fleet activity");
    const notice = element("p");
    notice.setAttribute("role", "status");
    main.append(notice);
    await watchJob(url, undefined, {
      signal: abort.signal,
      onSnapshot,
      onDiagnostic: report,
      onResync: () => {
        notice.textContent = gapNotice;
        refreshProjection(notice);
      },
    });
    return;
  }
  if (view.kind !== "job") return;

  const report = view.step === undefined ? diagnostics(main, "Job activity") : undefined;
  const connection = element("p", "Connecting to Signal…");
  connection.setAttribute("role", "status");
  const notice = element("p");
  notice.setAttribute("role", "status");
  const liveTransfersStrip = element("div");
  liveTransfersStrip.className = "artifact-transfers";
  liveTransfersStrip.setAttribute("aria-label", "Observed artifact transfers");
  liveTransfersStrip.hidden = true;
  const seenTransfers = new Map<string, ArtifactTransfer>();
  const recordTransferEntry = (item: ArtifactTransfer): boolean => {
    const key = artifactTransferKey(item);
    if (seenTransfers.has(key)) return false;
    if (seenTransfers.size >= MAX_TRANSFERS) {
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
      renderArtifactTransfers(liveTransfersStrip, [...seenTransfers.values()]);
    }
  };
  main.append(liveTransfersStrip, connection, notice);
  const figure = element("figure");
  const summary = element("figcaption", "No memory samples observed.");
  figure.append(summary);
  if (view.step === undefined) main.append(figure);
  const stepList = element("ul");
  const noSteps = element("p", "No step events observed.");
  if (view.step === undefined) main.append(element("h2", "Steps"), noSteps, stepList);
  const steps = new Map<number, HTMLAnchorElement>();
  const live = logPanel(
    main,
    view.step === undefined ? "Live job logs" : "Live step logs",
    "Waiting for log events.",
  );
  const logStatus = element("p");
  const stored = logPanel(main, "Stored job logs", "No stored output yet.");
  main.append(logStatus);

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
      logStatus.textContent = "";
    } catch (error) {
      if (isAborted(signal) || isAborted(abort.signal) || isAbortError(error)) return;
      logStatus.textContent = String(error);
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
  });

  const connect = (): Promise<void> =>
    watchJob(url, view.job.id, {
      onDiagnostic: (event) => {
        report?.(event);
        if (
          isNewerProjection(event.id, liveView.seq) &&
          (event.kind === "job.queued" ||
            event.kind === "job.assigned" ||
            event.kind === "job.started" ||
            event.kind === "job.completed")
        ) {
          refreshProjection(notice);
        }
      },
      signal: abort.signal,
      onSnapshot,
      onConnect: () => {
        connection.textContent = "Connected to Signal";
      },
      onError: () => {
        connection.textContent = "Signal connection interrupted. Reconnecting…";
      },
      onResync: () => {
        notice.textContent = gapNotice;
        refreshProjection(notice);
        eof = false;
        if (logLoop === undefined) startLogLoop();
        else logLoop.trigger();
      },
      onStep: (step) => {
        const viewTitle = snapshot.querySelector("h1");
        if (view.step === step.number && viewTitle) {
          viewTitle.textContent = `${step.name} · ${step.conclusion ?? step.status}`;
        }
        let anchor = steps.get(step.number);
        if (!anchor) {
          if (steps.size >= MAX_STEPS) {
            const oldestStep = steps.entries().next().value;
            if (oldestStep !== undefined) {
              steps.delete(oldestStep[0]);
              oldestStep[1].parentElement?.remove();
            }
          }
          anchor = link("", href([...path, String(step.number)], view.job.run_attempt));
          steps.set(step.number, anchor);
          const row = element("li");
          row.append(anchor);
          stepList.append(row);
          noSteps.hidden = true;
        }
        anchor.textContent = `${String(step.number)}. ${step.name} · ${step.conclusion ?? step.status}`;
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
        if (samples.size > MAX_CHART_SAMPLES) {
          if (samplesSorted) {
            const oldest = samples.keys().next().value;
            if (oldest !== undefined) samples.delete(oldest);
          } else {
            const sortedEntries = [...samples.entries()].sort((a, b) => a[0] - b[0]);
            samples.clear();
            const kept = sortedEntries.slice(sortedEntries.length - MAX_CHART_SAMPLES);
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
          summary.textContent = `Memory use, MiB · latest ${rss.at(-1)?.toFixed(1) ?? "—"}`;
          if (chart) chart.setData(data);
          else
            chart = new uPlot(
              {
                width: Math.max(280, Math.min(900, figure.clientWidth)),
                height: 240,
                series: [{}, { label: "Memory (MiB)", stroke: "#a9d3ff", points: { show: true } }],
                axes: [{ stroke: "#a9b5c8" }, { stroke: "#a9b5c8" }],
              },
              data,
              figure,
            );
        });
      },
    });
  await connect();
}

void start(root).catch((error: unknown) => {
  if (pageHidden) return;
  const message = element(
    "p",
    error instanceof Error ? error.message : "Unable to open the run explorer.",
  );
  message.setAttribute("role", "alert");
  root.replaceChildren(
    element("h1", "Run explorer"),
    message,
    link("Retry", location.href),
    link("Run explorer home", "/v2"),
  );
});
