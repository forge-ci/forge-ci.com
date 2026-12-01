import type {
  Attestation,
  AttestationOutputLine,
  AttestationRequest,
  AttestationStageTimings,
  RecentAttestation,
} from "./api";
import { duration, pct } from "./format";

export interface Distribution {
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface CompletedAttestation {
  readonly worker: string;
  readonly session: string;
  readonly action: string;
  readonly target: string | null;
  readonly exit_code: number;
  readonly started_unix_ms: number;
  readonly worker_ms: number;
  readonly command_ms: number;
  readonly publication_ms: number;
  readonly lock_ms?: number | null;
  readonly preparation_ms?: number | null;
  readonly postprocessing_ms?: number | null;
}

export interface Stats {
  readonly completed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly worker_ms: Distribution;
  readonly command_ms: Distribution;
  readonly publication_ms: Distribution;
  readonly lock_ms?: Distribution | null;
  readonly preparation_ms?: Distribution | null;
  readonly postprocessing_ms?: Distribution | null;
  readonly recent?: readonly CompletedAttestation[];
}

export interface HostAttestationView {
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
  readonly lastSeen: number | null;
  readonly attestation: Attestation | undefined;
}

export interface AttestationPanelHandle {
  updateLive(hosts: readonly HostAttestationView[], now: number): void;
  refreshStats(): Promise<void>;
}

const ATTESTATION_FRESH_S = 30;
const OUTBOX_FOLLOWUP_MS = 6000;

interface PipelineStageSpec {
  readonly id: string;
  readonly label: string;
  readonly matchStages: readonly string[];
}

const PAIRED_STAGES: readonly PipelineStageSpec[] = [
  { id: "lock", label: "Lock", matchStages: ["lock", "setup"] },
  { id: "prepare", label: "Prepare", matchStages: ["prepare"] },
  { id: "command", label: "Execute", matchStages: ["command", "dylint", "gate"] },
  { id: "postprocess", label: "Postprocess", matchStages: ["postprocess", "verify"] },
  { id: "publish", label: "Publish", matchStages: ["publish", "return"] },
];

const GATE_STAGES: readonly PipelineStageSpec[] = [
  { id: "setup", label: "Setup", matchStages: ["setup"] },
  { id: "prepare", label: "Prepare", matchStages: ["prepare"] },
  { id: "dylint", label: "Dylint", matchStages: ["dylint"] },
  { id: "gate", label: "Gate", matchStages: ["gate"] },
  { id: "verify", label: "Verify", matchStages: ["verify"] },
  { id: "return", label: "Return", matchStages: ["return"] },
];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function latency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return ms < 1000 ? `${String(ms)} ms` : duration(ms / 1000);
}

function distPair(dist: Distribution | null | undefined): string {
  if (dist === null || dist === undefined) return "—";
  if (dist.p50 === null && dist.p95 === null) return "—";
  return `${latency(dist.p50)} / ${latency(dist.p95)}`;
}

function shortSession(session: string): string {
  return session.length > 14 ? session.slice(0, 12) : session;
}

function formatOffset(tMs: number | undefined): string {
  if (tMs === undefined) return "";
  if (tMs < 1000) return `+${String(tMs)}ms`;
  return `+${(tMs / 1000).toFixed(1)}s`;
}

type HostTelemetryState = "reporting" | "stale" | "unreachable" | "no-worker";

interface EvaluatedHost {
  readonly view: HostAttestationView;
  readonly state: HostTelemetryState;
  readonly freshAttestation: Attestation | undefined;
  readonly staleAgeS: number | null;
}

function evaluateHost(view: HostAttestationView, now: number): EvaluatedHost {
  if (!view.online) {
    return { view, state: "unreachable", freshAttestation: undefined, staleAgeS: null };
  }
  const att = view.attestation;
  if (att === undefined) {
    return { view, state: "no-worker", freshAttestation: undefined, staleAgeS: null };
  }
  const age = Math.max(0, now - att.observedAt);
  if (age > ATTESTATION_FRESH_S) {
    return { view, state: "stale", freshAttestation: undefined, staleAgeS: age };
  }
  return { view, state: "reporting", freshAttestation: att, staleAgeS: null };
}

interface ActiveEntry {
  readonly key: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly request: AttestationRequest;
}

function activeEntryKey(hostId: string, request: AttestationRequest): string {
  return `${hostId}:${request.session ?? request.command}`;
}

function stageIndex(stages: readonly PipelineStageSpec[], stage: string | undefined): number {
  if (stage === undefined) return -1;
  return stages.findIndex((spec) => spec.matchStages.includes(stage));
}

function stageTimingMs(
  timings: AttestationStageTimings | undefined,
  stageId: string,
): number | undefined {
  if (timings === undefined) return undefined;
  switch (stageId) {
    case "lock":
      return timings.lockMs;
    case "prepare":
      return timings.preparationMs;
    case "command":
      return timings.commandMs;
    case "postprocess":
      return timings.postprocessingMs;
    case "publish":
      return timings.publicationMs;
    default:
      return undefined;
  }
}

function renderOutputViewer(
  key: string,
  lines: readonly AttestationOutputLine[],
  totalLines: number | undefined,
  truncated: boolean | undefined,
  expandedSet: Set<string>,
  onToggle: () => void,
): HTMLElement {
  const wrapper = el("div", "attest-output-wrap");
  const isOpen = expandedSet.has(key);
  const count = lines.length;
  const controls = el("div", "attest-output-controls");

  const toggle = el(
    "button",
    "attest-output-toggle",
    isOpen
      ? `Hide stdout/stderr snapshot (${String(count)})`
      : `Show stdout/stderr snapshot (${String(count)} lines)`,
  );
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(isOpen));
  toggle.addEventListener("click", () => {
    if (expandedSet.has(key)) {
      expandedSet.delete(key);
    } else {
      expandedSet.add(key);
    }
    onToggle();
  });
  controls.append(toggle);

  const latest = lines.at(-1);
  if (!isOpen && latest !== undefined) {
    const preview = el(
      "code",
      `attest-output-preview attest-stream-${latest.stream}`,
      `${latest.stream === "stderr" ? "err" : "out"}: ${latest.text}`,
    );
    controls.append(preview);
  }
  wrapper.append(controls);

  if (isOpen) {
    const panel = el("div", "attest-output-panel");
    const header = el("div", "attest-output-header");
    const summary =
      truncated === true && totalLines !== undefined && totalLines > count
        ? `Showing latest ${String(count)} of ${String(totalLines)} lines (scrubbed)`
        : `${String(count)} lines captured (scrubbed)`;
    header.append(el("span", "attest-output-meta", summary));
    const copy = el("button", "attest-copy-btn", "Copy");
    copy.type = "button";
    copy.addEventListener("click", () => {
      const payload = lines.map((line) => `[${line.stream}] ${line.text}`).join("\n");
      if ("clipboard" in navigator) {
        void navigator.clipboard.writeText(payload).then(
          () => {
            copy.textContent = "Copied";
          },
          () => {
            copy.textContent = "Copy failed";
          },
        );
      }
    });
    header.append(copy);
    panel.append(header);

    const log = el("div", "attest-output-lines");
    log.setAttribute("role", "log");
    for (const line of lines) {
      const row = el("div", `attest-output-line attest-stream-${line.stream}`);
      const badge = el(
        "span",
        `attest-stream-tag attest-stream-tag-${line.stream}`,
        line.stream === "stderr" ? "stderr" : "stdout",
      );
      const timeTag = el("span", "attest-line-time", formatOffset(line.tMs));
      const text = el("span", "attest-line-text", line.text);
      row.append(badge, timeTag, text);
      log.append(row);
    }
    panel.append(log);
    wrapper.append(panel);
  }
  return wrapper;
}

function renderRequestStepper(request: AttestationRequest): HTMLElement {
  const stages = request.kind === "gate" ? GATE_STAGES : PAIRED_STAGES;
  const activeIdx = stageIndex(stages, request.stage);
  const stepper = el("ol", "attest-stepper");
  stepper.setAttribute("aria-label", "Request pipeline stages");
  stages.forEach((spec, idx) => {
    const state =
      activeIdx < 0
        ? "unknown"
        : idx < activeIdx
          ? "done"
          : idx === activeIdx
            ? "active"
            : "pending";
    const item = el("li", `attest-step attest-step-${state}`);
    item.append(el("span", "attest-step-name", spec.label));
    const doneMs = stageTimingMs(request.timings, spec.id);
    if (state === "done" && doneMs !== undefined) {
      item.append(el("span", "attest-step-time", latency(doneMs)));
    } else if (state === "active" && request.stageElapsedS !== undefined) {
      item.append(el("span", "attest-step-time", duration(request.stageElapsedS)));
    }
    stepper.append(item);
  });
  return stepper;
}

function renderActiveCard(
  entry: ActiveEntry,
  expandedOutputs: Set<string>,
  rerender: () => void,
): HTMLElement {
  const { request, hostLabel, key } = entry;
  const card = el("article", "attest-request-card");
  const head = el("div", "attest-request-head");
  const left = el("div", "attest-request-identity");
  left.append(
    el("span", "attest-badge attest-badge-worker", hostLabel),
    el(
      "span",
      `attest-badge attest-badge-${request.kind === "gate" ? "gate" : "paired"}`,
      request.kind === "gate" ? "Remote gate" : "Paired worker",
    ),
  );
  if (request.session !== undefined) {
    const sid = el("code", "attest-session-id", shortSession(request.session));
    sid.title = `Session ${request.session}`;
    left.append(sid);
  }
  const titleText =
    request.action !== undefined
      ? request.crate !== null
        ? `${request.action} · ${request.crate}`
        : request.action
      : (request.crate ?? request.command);
  left.append(el("strong", "attest-request-title", titleText));
  if (request.target !== undefined) {
    left.append(el("code", "attest-target", request.target));
  }

  const right = el(
    "span",
    "attest-request-meta",
    `${duration(request.elapsedS)} · CPU ${pct(request.cpuPct)}`,
  );
  head.append(left, right);
  card.append(head);

  if (request.command.length > 0) {
    card.append(el("code", "attest-request-cmd", request.command));
  }
  card.append(renderRequestStepper(request));

  const tail = request.outputTail;
  if (tail !== undefined && tail.length > 0) {
    card.append(
      renderOutputViewer(
        `active:${key}`,
        tail,
        request.outputLinesTotal,
        request.outputTruncated,
        expandedOutputs,
        rerender,
      ),
    );
  } else {
    card.append(
      el(
        "p",
        "attest-no-output",
        "Live stdout/stderr snapshot not available for this worker process yet.",
      ),
    );
  }
  return card;
}

interface MergedCompletedRow {
  readonly key: string;
  readonly worker: string;
  readonly session: string;
  readonly action: string;
  readonly crate: string | null;
  readonly target: string | null;
  readonly exitCode: number;
  readonly startedAtMs: number;
  readonly workerMs: number;
  readonly commandMs: number | undefined;
  readonly publicationMs: number | undefined;
  readonly lockMs: number | undefined;
  readonly preparationMs: number | undefined;
  readonly postprocessingMs: number | undefined;
  readonly outputLinesTotal: number;
  readonly outputTruncated: boolean;
  readonly outputTail: readonly AttestationOutputLine[];
  readonly source: "signal" | "worker";
}

function mergeRecentCompleted(
  stats: Stats | null,
  evaluatedHosts: readonly EvaluatedHost[],
): MergedCompletedRow[] {
  const workerRecent = new Map<string, { host: string; rec: RecentAttestation }>();
  for (const host of evaluatedHosts) {
    for (const rec of host.freshAttestation?.recent ?? []) {
      workerRecent.set(`${host.view.id}:${rec.session}`, { host: host.view.id, rec });
    }
  }
  const rows: MergedCompletedRow[] = [];
  const seen = new Set<string>();

  for (const item of stats?.recent ?? []) {
    const k = `${item.worker}:${item.session}`;
    seen.add(k);
    const local = workerRecent.get(k)?.rec;
    rows.push({
      key: k,
      worker: item.worker,
      session: item.session,
      action: item.action,
      crate: local?.crate ?? null,
      target: item.target ?? local?.target ?? null,
      exitCode: item.exit_code,
      startedAtMs: item.started_unix_ms,
      workerMs: item.worker_ms,
      commandMs: item.command_ms,
      publicationMs: item.publication_ms,
      lockMs: item.lock_ms ?? local?.timings?.lockMs,
      preparationMs: item.preparation_ms ?? local?.timings?.preparationMs,
      postprocessingMs: item.postprocessing_ms ?? local?.timings?.postprocessingMs,
      outputLinesTotal: local?.outputLinesTotal ?? 0,
      outputTruncated: local?.outputTruncated ?? false,
      outputTail: local?.outputTail ?? [],
      source: "signal",
    });
  }

  for (const [k, { host, rec }] of workerRecent) {
    if (seen.has(k)) continue;
    rows.push({
      key: k,
      worker: host,
      session: rec.session,
      action: rec.action,
      crate: rec.crate,
      target: rec.target,
      exitCode: rec.exitCode,
      startedAtMs: Math.round(rec.startedAt * 1000),
      workerMs:
        rec.timings?.workerMs ?? Math.max(0, Math.round((rec.finishedAt - rec.startedAt) * 1000)),
      commandMs: rec.timings?.commandMs,
      publicationMs: rec.timings?.publicationMs,
      lockMs: rec.timings?.lockMs,
      preparationMs: rec.timings?.preparationMs,
      postprocessingMs: rec.timings?.postprocessingMs,
      outputLinesTotal: rec.outputLinesTotal,
      outputTruncated: rec.outputTruncated,
      outputTail: rec.outputTail,
      source: "worker",
    });
  }

  rows.sort((a, b) => b.startedAtMs - a.startedAtMs);
  return rows.slice(0, 20);
}

export function mountAttestationStats(panel: HTMLElement): AttestationPanelHandle {
  const container = el("div", "attest-layout");
  const pipelineCard = el("section", "chart-card attest-section");
  const liveCard = el("section", "chart-card attest-section");
  const completedCard = el("section", "chart-card attest-section");
  container.append(pipelineCard, liveCard, completedCard);
  panel.replaceChildren(container);

  let latestHosts: readonly HostAttestationView[] = [];
  let latestNow = Date.now() / 1000;
  let statsState:
    | { readonly kind: "loading" }
    | { readonly kind: "ok"; readonly stats: Stats }
    | { readonly kind: "error" } = { kind: "loading" };
  let previousActiveKeys = new Set<string>();
  let followupTimer: ReturnType<typeof setTimeout> | undefined;
  const expandedOutputs = new Set<string>();

  function renderPipeline(
    evaluated: readonly EvaluatedHost[],
    active: readonly ActiveEntry[],
  ): void {
    const head = el("div", "attest-section-head");
    const titleWrap = el("div");
    titleWrap.append(
      el("h2", undefined, "Attestation pipeline"),
      el(
        "p",
        "chart-desc",
        "End-to-end flow from paired workers and remote gates through outbox delivery to 24-hour Signal statistics.",
      ),
    );
    const refresh = el("button", "admin-details-button", "Refresh 24h stats");
    refresh.type = "button";
    refresh.disabled = statsState.kind === "loading";
    refresh.addEventListener("click", () => void refreshStats());
    head.append(titleWrap, refresh);

    const stats = statsState.kind === "ok" ? statsState.stats : null;
    const stagesBar = el("ol", "attest-pipeline-flow");
    stagesBar.setAttribute("aria-label", "Attestation pipeline stages");

    const stageDefs: readonly {
      readonly label: string;
      readonly count: number;
      readonly latencyText: string;
      readonly status: "ok" | "active" | "warn" | "error";
      readonly sub: string;
    }[] = [
      {
        label: "Lock",
        count: active.filter((e) => e.request.stage === "lock" || e.request.stage === "setup")
          .length,
        latencyText: distPair(stats?.lock_ms),
        status: active.some((e) => e.request.stage === "lock" || e.request.stage === "setup")
          ? "active"
          : "ok",
        sub: "24h p50 / p95",
      },
      {
        label: "Prepare",
        count: active.filter((e) => e.request.stage === "prepare").length,
        latencyText: distPair(stats?.preparation_ms),
        status: active.some((e) => e.request.stage === "prepare") ? "active" : "ok",
        sub: "24h p50 / p95",
      },
      {
        label: "Execute",
        count: active.filter(
          (e) =>
            e.request.stage === "command" ||
            e.request.stage === "dylint" ||
            e.request.stage === "gate" ||
            e.request.stage === undefined,
        ).length,
        latencyText: distPair(stats?.command_ms),
        status: active.some(
          (e) =>
            e.request.stage === "command" ||
            e.request.stage === "dylint" ||
            e.request.stage === "gate" ||
            e.request.stage === undefined,
        )
          ? "active"
          : "ok",
        sub: "24h p50 / p95",
      },
      {
        label: "Postprocess",
        count: active.filter(
          (e) => e.request.stage === "postprocess" || e.request.stage === "verify",
        ).length,
        latencyText: distPair(stats?.postprocessing_ms),
        status: active.some(
          (e) => e.request.stage === "postprocess" || e.request.stage === "verify",
        )
          ? "active"
          : "ok",
        sub: "24h p50 / p95",
      },
      {
        label: "Publish",
        count: active.filter((e) => e.request.stage === "publish" || e.request.stage === "return")
          .length,
        latencyText: distPair(stats?.publication_ms),
        status: active.some((e) => e.request.stage === "publish" || e.request.stage === "return")
          ? "active"
          : "ok",
        sub: "24h p50 / p95",
      },
    ];

    for (const st of stageDefs) {
      const node = el("li", `attest-flow-node attest-flow-${st.status}`);
      const top = el("div", "attest-flow-top");
      top.append(el("span", "attest-flow-label", st.label));
      if (st.count > 0) {
        top.append(el("span", "attest-flow-count", `${String(st.count)} active`));
      }
      node.append(
        top,
        el("div", "attest-flow-value", st.latencyText),
        el("div", "attest-flow-sub", st.sub),
      );
      stagesBar.append(node);
    }

    // Outbox hop
    let totalPending = 0;
    let anyDeliveryError = false;
    let anyUnconfigured = false;
    let knownWorkers = 0;
    for (const h of evaluated) {
      const p = h.freshAttestation?.pipeline;
      if (p !== undefined) {
        knownWorkers += 1;
        totalPending += p.outboxPending ?? 0;
        if (p.lastDeliveryError !== undefined) anyDeliveryError = true;
        if (p.statsConfigured === false) anyUnconfigured = true;
      }
    }
    const outboxStatus = anyDeliveryError
      ? "error"
      : anyUnconfigured || totalPending > 0
        ? "warn"
        : "ok";
    const outboxNode = el("li", `attest-flow-node attest-flow-${outboxStatus}`);
    outboxNode.append(
      el("div", "attest-flow-top", "Outbox"),
      el(
        "div",
        "attest-flow-value",
        knownWorkers === 0
          ? "No telemetry"
          : anyDeliveryError
            ? `Error (${String(totalPending)} queued)`
            : anyUnconfigured
              ? "Unconfigured"
              : `${String(totalPending)} queued`,
      ),
      el("div", "attest-flow-sub", knownWorkers === 0 ? "Upgrade worker" : "Worker → Signal POST"),
    );
    stagesBar.append(outboxNode);

    // Signal Stats hop
    const signalStatus =
      statsState.kind === "error" ? "error" : statsState.kind === "loading" ? "warn" : "ok";
    const signalNode = el("li", `attest-flow-node attest-flow-${signalStatus}`);
    signalNode.append(
      el("div", "attest-flow-top", "Signal Stats"),
      el(
        "div",
        "attest-flow-value",
        statsState.kind === "ok"
          ? `${String(statsState.stats.completed)} in 24h`
          : statsState.kind === "loading"
            ? "Loading…"
            : "Unavailable",
      ),
      el(
        "div",
        "attest-flow-sub",
        statsState.kind === "ok"
          ? `${String(statsState.stats.succeeded)} passed · ${String(statsState.stats.failed)} failed`
          : "GET /api/attestation-stats",
      ),
    );
    stagesBar.append(signalNode);

    const workersGrid = el("div", "attest-workers");
    for (const host of evaluated) {
      const card = el("div", "attest-worker-pill");
      const pillKind =
        host.state === "reporting"
          ? "live"
          : host.state === "stale" || host.state === "no-worker"
            ? "stale"
            : "none";
      const stateLabel =
        host.state === "reporting"
          ? "Reporting"
          : host.state === "stale"
            ? `Stale (${duration(host.staleAgeS ?? 0)})`
            : host.state === "no-worker"
              ? "No worker telemetry"
              : "Unreachable";
      const badge = el("span", `status status-${pillKind}`);
      badge.append(
        el("span", "status-icon", pillKind === "live" ? "●" : pillKind === "stale" ? "▲" : "○"),
        el("span", undefined, stateLabel),
      );
      const top = el("div", "attest-worker-top");
      top.append(el("strong", undefined, host.view.label), badge);
      card.append(top);

      const att = host.freshAttestation;
      const pipe = att?.pipeline;
      const details: string[] = [];
      if (att !== undefined) {
        details.push(`${String(att.running)} active · CPU ${pct(att.cpuPct)}`);
      }
      if (pipe?.workerVersion !== undefined) details.push(`soldr v${pipe.workerVersion}`);
      if (pipe?.statsConfigured === true) {
        details.push(`stats OK · ${String(pipe.outboxPending ?? 0)} pending`);
      } else if (pipe?.statsConfigured === false) {
        details.push("stats unconfigured");
      }
      if (pipe?.lastDeliveryError !== undefined) {
        details.push(`delivery error: ${pipe.lastDeliveryError}`);
      }
      card.append(
        el(
          "p",
          `attest-worker-meta${pipe?.lastDeliveryError !== undefined ? " admin-failed" : ""}`,
          details.length > 0 ? details.join(" · ") : "Waiting for live worker heartbeat",
        ),
      );
      workersGrid.append(card);
    }

    pipelineCard.replaceChildren(head, stagesBar, workersGrid);
  }

  function renderLive(evaluated: readonly EvaluatedHost[], active: readonly ActiveEntry[]): void {
    const head = el("div", "attest-section-head");
    const reportingCount = evaluated.filter((h) => h.state === "reporting").length;
    const countLabel = `${String(active.length)} running · ${String(reportingCount)} of ${String(evaluated.length)} workers reporting`;
    const titleWrap = el("div");
    titleWrap.append(
      el("h2", undefined, "Live activity · In-progress attestations"),
      el("p", "chart-desc", countLabel),
    );
    head.append(titleWrap);

    const children: HTMLElement[] = [head];

    const degraded = evaluated.filter((h) => h.state !== "reporting");
    if (degraded.length > 0 && evaluated.length > 0) {
      const parts = degraded.map((h) => {
        if (h.state === "unreachable") return `${h.view.label} (unreachable)`;
        if (h.state === "stale") return `${h.view.label} (stale ${duration(h.staleAgeS ?? 0)})`;
        return `${h.view.label} (no attestation worker reporting)`;
      });
      const warn = el(
        "p",
        "attest-telemetry-banner",
        `Partial telemetry: ${parts.join(", ")}. Active counts cover only reporting workers.`,
      );
      warn.setAttribute("role", "status");
      children.push(warn);
    }

    if (active.length === 0) {
      const msg =
        evaluated.length === 0
          ? "Waiting for worker fleet status…"
          : reportingCount === 0
            ? "No attestation workers are currently reporting live telemetry."
            : "No attestations are currently running.";
      const empty = el("p", "empty", msg);
      empty.setAttribute("role", "status");
      children.push(empty);
    } else {
      const list = el("div", "attest-request-list");
      for (const entry of active) {
        list.append(renderActiveCard(entry, expandedOutputs, renderAll));
      }
      children.push(list);
    }

    liveCard.replaceChildren(...children);
  }

  function renderCompleted(evaluated: readonly EvaluatedHost[]): void {
    const head = el("div", "attest-section-head");
    const titleWrap = el("div");
    titleWrap.append(
      el("h2", undefined, "Completed attestations · Last 24 hours"),
      el(
        "p",
        "chart-desc",
        "Authoritative 24-hour paired-worker completion totals from Signal, paired with recent worker stdout/stderr snapshots.",
      ),
    );
    head.append(titleWrap);

    const status = el("p");
    status.setAttribute("role", "status");
    const children: HTMLElement[] = [head, status];

    if (statsState.kind === "loading") {
      status.textContent = "Loading attestation statistics…";
    } else if (statsState.kind === "error") {
      status.textContent = "Attestation statistics are unavailable.";
    } else {
      const stats = statsState.stats;
      if (stats.completed === 0) {
        status.textContent = "No completed attestations in this period.";
      } else {
        status.textContent = "";
        const metrics = el("dl", "attest-metrics");
        const addMetric = (label: string, text: string, extraClass?: string): void => {
          const item = el("div", "attest-metric-item");
          item.append(el("dt", "tile-label", label), el("dd", extraClass, text));
          metrics.append(item);
        };
        addMetric("Completed", String(stats.completed));
        addMetric("Succeeded", String(stats.succeeded));
        addMetric("Failed", String(stats.failed), stats.failed > 0 ? "admin-failed" : undefined);
        addMetric("Worker time (p50 / p95)", distPair(stats.worker_ms));
        addMetric("Command time (p50 / p95)", distPair(stats.command_ms));
        addMetric("Attestation publication (p50 / p95)", distPair(stats.publication_ms));
        if (stats.lock_ms !== null && stats.lock_ms !== undefined && stats.lock_ms.p50 !== null) {
          addMetric("Lock wait (p50 / p95)", distPair(stats.lock_ms));
        }
        if (
          stats.preparation_ms !== null &&
          stats.preparation_ms !== undefined &&
          stats.preparation_ms.p50 !== null
        ) {
          addMetric("Preparation (p50 / p95)", distPair(stats.preparation_ms));
        }
        if (
          stats.postprocessing_ms !== null &&
          stats.postprocessing_ms !== undefined &&
          stats.postprocessing_ms.p50 !== null
        ) {
          addMetric("Postprocessing (p50 / p95)", distPair(stats.postprocessing_ms));
        }
        children.push(metrics);
      }
    }

    const recent = mergeRecentCompleted(
      statsState.kind === "ok" ? statsState.stats : null,
      evaluated,
    );
    if (recent.length > 0) {
      const recentWrap = el("div", "attest-recent");
      recentWrap.append(el("h3", "attest-subheading", "Recent completed attestations"));
      const list = el("div", "attest-recent-list");
      for (const row of recent) {
        const card = el("article", "attest-recent-item");
        const top = el("div", "attest-request-head");
        const left = el("div", "attest-request-identity");
        const ok = row.exitCode === 0;
        left.append(
          el(
            "span",
            `attest-badge ${ok ? "attest-badge-pass" : "attest-badge-fail"}`,
            ok ? "Passed" : `Failed (${String(row.exitCode)})`,
          ),
          el("span", "attest-badge attest-badge-worker", row.worker),
        );
        const sid = el("code", "attest-session-id", shortSession(row.session));
        sid.title = `Session ${row.session}`;
        left.append(sid);
        left.append(
          el(
            "strong",
            "attest-request-title",
            row.crate !== null ? `${row.action} · ${row.crate}` : row.action,
          ),
        );
        if (row.target !== null) {
          left.append(el("code", "attest-target", row.target));
        }
        if (row.source === "worker") {
          left.append(el("span", "attest-badge attest-badge-pending", "Awaiting Signal sync"));
        }
        const right = el(
          "span",
          "attest-request-meta",
          `${latency(row.workerMs)} · ${new Date(row.startedAtMs).toLocaleTimeString()}`,
        );
        top.append(left, right);
        card.append(top);

        const stageParts: string[] = [];
        if (row.lockMs !== undefined) stageParts.push(`lock ${latency(row.lockMs)}`);
        if (row.preparationMs !== undefined) stageParts.push(`prep ${latency(row.preparationMs)}`);
        if (row.commandMs !== undefined) stageParts.push(`exec ${latency(row.commandMs)}`);
        if (row.postprocessingMs !== undefined) {
          stageParts.push(`post ${latency(row.postprocessingMs)}`);
        }
        if (row.publicationMs !== undefined) {
          stageParts.push(`publish ${latency(row.publicationMs)}`);
        }
        if (stageParts.length > 0) {
          card.append(el("p", "attest-stage-summary", stageParts.join(" → ")));
        }

        if (row.outputTail.length > 0) {
          card.append(
            renderOutputViewer(
              `recent:${row.key}`,
              row.outputTail,
              row.outputLinesTotal,
              row.outputTruncated,
              expandedOutputs,
              renderAll,
            ),
          );
        }
        list.append(card);
      }
      recentWrap.append(list);
      children.push(recentWrap);
    }

    completedCard.replaceChildren(...children);
  }

  function renderAll(): void {
    const evaluated = latestHosts.map((view) => evaluateHost(view, latestNow));
    const active: ActiveEntry[] = [];
    for (const host of evaluated) {
      for (const req of host.freshAttestation?.requests ?? []) {
        active.push({
          key: activeEntryKey(host.view.id, req),
          hostId: host.view.id,
          hostLabel: host.view.label,
          request: req,
        });
      }
    }
    active.sort((a, b) => b.request.elapsedS - a.request.elapsedS);
    renderPipeline(evaluated, active);
    renderLive(evaluated, active);
    renderCompleted(evaluated);
  }

  async function refreshStats(): Promise<void> {
    if (statsState.kind !== "ok") {
      statsState = { kind: "loading" };
      renderAll();
    }
    try {
      const response = await fetch("/api/attestation-stats");
      if (!response.ok) throw new Error("Attestation statistics unavailable");
      const stats = (await response.json()) as Stats;
      statsState = { kind: "ok", stats };
    } catch {
      statsState = { kind: "error" };
    }
    renderAll();
  }

  function updateLive(hosts: readonly HostAttestationView[], now: number): void {
    latestHosts = hosts;
    latestNow = now;
    const currentKeys = new Set<string>();
    for (const view of hosts) {
      const ev = evaluateHost(view, now);
      for (const req of ev.freshAttestation?.requests ?? []) {
        currentKeys.add(activeEntryKey(view.id, req));
      }
    }
    let finishedAny = false;
    for (const prev of previousActiveKeys) {
      if (!currentKeys.has(prev)) {
        finishedAny = true;
        break;
      }
    }
    previousActiveKeys = currentKeys;
    renderAll();
    if (finishedAny) {
      void refreshStats();
      if (followupTimer !== undefined) clearTimeout(followupTimer);
      followupTimer = setTimeout(() => {
        followupTimer = undefined;
        void refreshStats();
      }, OUTBOX_FOLLOWUP_MS);
    }
  }

  void refreshStats();
  return { updateLive, refreshStats };
}
