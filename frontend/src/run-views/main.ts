import * as v from "valibot";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import "./style.css";
import { readResponseJsonValidated } from "../api-validate";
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
import { element, href, link, loadView, renderView } from "./views";

const root = qs(document, "#view", HTMLElement);
if (!root) throw new Error("Missing run explorer");
document.querySelector("#viewer-logout")?.addEventListener("click", () => {
  void fetch("/viewer/logout", { method: "POST" }).then((response) => {
    if (response.ok) location.assign("/");
  });
});

async function organizations(main: HTMLElement): Promise<void> {
  const response = await fetch("/api/run-views/orgs");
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
  const access = await fetch("/api/operator/access").catch(() => null);
  if (access?.ok === true) main.append(link("Fleet policy and routing overrides", "/v2/operator"));
}

const gapNotice = "Signal could not replay part of the feed. Activity may have gaps.";

async function start(main: HTMLElement): Promise<void> {
  const path = location.pathname.split("/").slice(2).filter(Boolean).map(decodeURIComponent);
  const query = new URLSearchParams(location.search);
  const [org] = path;
  if (org === undefined) {
    await organizations(main);
    return;
  }
  const abort = new AbortController();
  window.addEventListener("pagehide", () => {
    abort.abort();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  const load = (resource: string): Promise<Response> =>
    fetch(`/api/run-views/${encodeURIComponent(org)}${resource}`, { signal: abort.signal });
  const loadWithSignIn = async (resource: string): Promise<Response> => {
    const response = await load(resource);
    if (response.status === 401) location.assign("/viewer/login");
    return response;
  };
  main.replaceChildren(element("p", "Loading Signal snapshot…"));
  const refresh = (): ReturnType<typeof loadView> => loadView(path, loadWithSignIn, query);
  const view = await refresh();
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
  const url = `/api/run-views/${encodeURIComponent(org)}/events`;
  if (view.kind === "org") {
    const report = diagnostics(main, "Fleet activity");
    const notice = element("p");
    notice.setAttribute("role", "status");
    main.append(notice);
    await watchJob(url, undefined, {
      signal: abort.signal,
      onDiagnostic: report,
      onResync: () => {
        notice.textContent = gapNotice;
        void refresh()
          .then((fresh) => {
            renderView(snapshot, fresh);
          })
          .catch((error: unknown) => {
            notice.append(" ", String(error));
          });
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
  for (const existing of view.job.artifact_transfers ?? []) {
    seenTransfers.set(artifactTransferKey(existing), existing);
  }
  const recordTransfers = (items: readonly ArtifactTransfer[]): void => {
    let added = false;
    for (const item of items) {
      const key = artifactTransferKey(item);
      if (!seenTransfers.has(key)) {
        seenTransfers.set(key, item);
        added = true;
      }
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
  let reading = false;
  const pull = async (): Promise<void> => {
    if (reading || eof || abort.signal.aborted) return;
    reading = true;
    try {
      for (;;) {
        const page = await readLogs(loadWithSignIn, view.job.id, offset, stored);
        if (page.artifact_transfers !== undefined && page.artifact_transfers.length > 0) {
          recordTransfers(page.artifact_transfers);
        }
        eof = page.eof;
        const advanced = page.next > offset;
        if (advanced) offset = page.next;
        if (!advanced || eof) break;
      }
      logStatus.textContent = "";
    } catch (error) {
      logStatus.textContent = String(error);
    } finally {
      reading = false;
    }
  };
  void pull();
  const poll = window.setInterval(() => void pull(), 4000);
  abort.signal.addEventListener(
    "abort",
    () => {
      window.clearInterval(poll);
    },
    { once: true },
  );

  const samples = new Map<number, number>();
  let chart: uPlot | undefined;
  let drawing = false;
  const connect = (): Promise<void> =>
    watchJob(url, view.job.id, {
      ...(report && { onDiagnostic: report }),
      signal: abort.signal,
      onConnect: () => {
        connection.textContent = "Connected to Signal";
      },
      onError: () => {
        connection.textContent = "Signal connection interrupted. Reconnecting…";
      },
      onResync: () => {
        notice.textContent = gapNotice;
        void refresh()
          .then((fresh) => {
            if (view.step === undefined) renderView(snapshot, fresh);
          })
          .catch((error: unknown) => {
            notice.append(" ", String(error));
          });
        eof = false;
        void pull();
      },
      onStep: (step) => {
        const viewTitle = snapshot.querySelector("h1");
        if (view.step === step.number && viewTitle) {
          viewTitle.textContent = `${step.name} · ${step.conclusion ?? step.status}`;
        }
        let anchor = steps.get(step.number);
        if (!anchor) {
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
          live(line.endsWith("\n") ? line : `${line}\n`);
      },
      onMemory: (time, mib) => {
        if (view.step !== undefined || !Number.isFinite(time) || !Number.isFinite(mib)) return;
        samples.set(time / 1000, mib);
        if (drawing) return;
        drawing = true;
        requestAnimationFrame(() => {
          drawing = false;
          const times = [...samples.keys()].sort((a, b) => a - b);
          const rss = times.map((timestamp) => samples.get(timestamp) ?? 0);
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
