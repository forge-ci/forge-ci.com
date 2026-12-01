import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import "./style.css";
import { readLogs, watchJob } from "./feed";
import { loadProfiles, renderProfiles } from "./memory-profiles";
import { element, href, link, loadView, renderView } from "./views";

const root = document.querySelector<HTMLElement>("#view");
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
  const orgs: string[] = (await response.json()) as string[];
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

function logPanel(parent: HTMLElement, title: string, empty: string): (text: string) => void {
  const heading = element("h2", title);
  const output = element("pre", empty);
  output.tabIndex = 0;
  heading.id = title.toLowerCase().replaceAll(" ", "-");
  output.setAttribute("aria-labelledby", heading.id);
  parent.append(heading, output);
  const batches: string[] = [];
  let queued = false;
  let initialized = false;
  return (text) => {
    batches.push(text);
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 4;
      if (!initialized) output.replaceChildren();
      initialized = true;
      output.append(document.createTextNode(batches.join("")));
      batches.length = 0;
      queued = false;
      if (atEnd) output.scrollTop = output.scrollHeight;
    });
  };
}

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
  renderView(main, view);
  const profile = query.get("profile");
  if (view.kind === "repo" && profile !== null) {
    main.replaceChildren(element("p", "Loading retained Signal memory samples…"));
    renderProfiles(main, path, await loadProfiles(path, loadWithSignIn), profile);
    if (location.hash === "#sampled-jobs")
      document.getElementById("sampled-jobs")?.scrollIntoView();
    return;
  }
  if (view.kind !== "job") return;

  const viewTitle = main.querySelector("h1");
  const connection = element("p", "Connecting to Signal…");
  connection.setAttribute("role", "status");
  const notice = element("p");
  notice.setAttribute("role", "status");
  main.append(connection, notice);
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
        eof = page.eof;
        if (page.next <= offset || eof) break;
        offset = page.next;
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
    watchJob(`/api/run-views/${encodeURIComponent(org)}/events`, view.job.id, {
      signal: abort.signal,
      onConnect: () => {
        connection.textContent = "Connected to Signal";
      },
      onError: () => {
        connection.textContent = "Signal connection interrupted. Reconnecting…";
      },
      onResync: () => {
        notice.textContent =
          "Signal could not replay part of the feed. Step logs and memory samples may have gaps.";
        void refresh()
          .then((fresh) => {
            if (fresh.kind === "job" && view.step === undefined && viewTitle) {
              viewTitle.textContent = `${fresh.job.name ?? "Job"} · ${fresh.job.conclusion ?? fresh.job.status}`;
            }
          })
          .catch((error: unknown) => {
            notice.append(" ", String(error));
          });
        void pull();
      },
      onStep: (step) => {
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
