import { renderLaneChip } from "./git-ops-chips";
import { node, option, table } from "./git-ops-dom";
import { createPoller } from "./git-ops-poller";
import { buildHostLaneViews, type HostLaneInput } from "./git-ops-view";
import styles from "./git-ops.module.css";
import { type DeployModeStatus, parseDeployMode, renderDeployModeInline } from "./host-telemetry";
import { formatDateTime, fromUnixSeconds } from "./time";

export interface FleetHost {
  readonly host: string;
  readonly state: "serving" | "draining" | "deploying" | "offline" | "unknown";
  readonly drain: {
    readonly owner: string | null;
    readonly reason: string | null;
    readonly rollout_id?: string | null;
    readonly expires_at: number | null;
  } | null;
  readonly deploy: {
    readonly owner: string | null;
    readonly step: string | null;
    readonly ref: string | null;
  } | null;
  readonly busy: number | null;
  readonly capacity: number | null;
  readonly queued: number | null;
  readonly lanes?: readonly HostLaneInput[];
  readonly deploy_mode?: DeployModeStatus | null;
}

interface FleetPolicy {
  readonly hosts: readonly FleetHost[];
  readonly signal_policy_hash: string | null;
  readonly always_drain_before_update: boolean;
  readonly update_deadline_minutes: number;
  readonly max_request_deadline_minutes: number;
}

interface Receipt {
  readonly id: string;
  readonly expires_at: number | null;
}

const endpoint = "/api/git-ops/fleet";
const states: Record<FleetHost["state"], string> = {
  serving: "Serving",
  draining: "Draining",
  deploying: "Deploying",
  offline: "Offline",
  unknown: "Awaiting host policy telemetry",
};

function formatDeadline(seconds: number): string {
  return formatDateTime(fromUnixSeconds(seconds));
}

function markerDetails(host: FleetHost): HTMLElement {
  const details = node("div");
  const deployMode = parseDeployMode(host.deploy_mode);
  const synthesizedByDeployMode =
    deployMode !== undefined && host.deploy?.owner === "forge-deploy-mode";
  const drainSynthesizedByDeployMode =
    deployMode !== undefined && host.drain?.owner === "forge-deploy-mode";
  if (host.drain !== null && !drainSynthesizedByDeployMode) {
    details.append(
      node("div", `Drain owner · ${host.drain.owner ?? "Unavailable"}`),
      node("div", `Reason · ${host.drain.reason ?? "Unavailable"}`),
      node(
        "div",
        `Deadline · ${host.drain.expires_at === null ? "Unavailable" : formatDeadline(host.drain.expires_at)}`,
      ),
    );
  }
  if (host.deploy !== null && !synthesizedByDeployMode) {
    details.append(
      node("div", `Rollout step · ${host.deploy.step ?? "Unavailable"}`),
      node("div", `Ref · ${host.deploy.ref ?? "Unavailable"}`),
      node("div", `Lock owner · ${host.deploy.owner ?? "Unavailable"}`),
    );
  }
  const deployModeNode = renderDeployModeInline(deployMode);
  if (deployModeNode !== null) {
    details.append(deployModeNode);
  }
  if (!details.hasChildNodes()) details.textContent = "—";
  return details;
}

function field(label: string, input: HTMLElement): HTMLLabelElement {
  const result = node("label");
  result.className = styles.opsActionField;
  result.append(node("span", label), input);
  return result;
}

function capacityCell(entry: FleetHost): HTMLElement | string {
  const lanes = entry.lanes ?? [];
  if (lanes.length > 0) {
    const container = node("div");
    container.className = styles.opsFleetLanes;
    container.append(...buildHostLaneViews(entry.host, lanes).map(renderLaneChip));
    return container;
  }
  if (entry.capacity === null || entry.busy === null || entry.queued === null) {
    return "Unavailable";
  }
  return `${String(entry.busy)}/${String(entry.capacity)} busy · ${String(entry.queued)} queued`;
}

async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const parsed: unknown = await response.json();
    if (typeof parsed === "object" && parsed !== null && "detail" in parsed) {
      const detail = (parsed as { readonly detail: unknown }).detail;
      if (typeof detail === "string" && detail.trim() !== "") return detail.trim();
    }
  } catch {
    // Non-JSON error body.
  }
  return null;
}

export interface FleetPolicyOptions {
  readonly isPaused?: () => boolean;
}

export interface FleetPolicyHandle {
  notify(): void;
}

export function mountFleetPolicy(
  panel: HTMLElement,
  options?: FleetPolicyOptions,
): FleetPolicyHandle {
  const isPaused = options?.isPaused ?? ((): boolean => false);
  const policy = node("p");
  const revision = node("p");
  revision.className = styles.opsStatus;
  const status = node("p", "Loading fleet policy…");
  status.className = styles.opsStatus;
  status.setAttribute("role", "status");

  const alertBanner = node("div");
  alertBanner.className = styles.opsAlert;
  alertBanner.setAttribute("role", "alert");
  alertBanner.hidden = true;
  const alertText = node("span");
  const retryButton = node("button", "Retry");
  retryButton.type = "button";
  alertBanner.append(alertText, retryButton);

  const rows = node("div");

  const requestSection = node("section");
  requestSection.hidden = true;
  const form = node("form");
  form.className = styles.opsActionForm;
  const host = node("select");
  const action = node("select");
  action.append(option("drain", "Drain"), option("undrain", "Undo drain"));
  const reason = node("input");
  reason.required = true;
  reason.maxLength = 240;
  reason.placeholder = "Reason (e.g. kernel update)";
  const deadline = node("input");
  deadline.type = "number";
  deadline.min = "1";
  deadline.step = "1";
  deadline.required = true;
  const deadlineField = field("Deadline (minutes)", deadline);
  action.addEventListener("change", () => {
    deadline.disabled = action.value !== "drain";
    deadlineField.hidden = deadline.disabled;
  });
  const submit = node("button", "Record request");
  submit.type = "submit";
  const receipt = node("p");
  receipt.className = styles.opsStatus;
  receipt.setAttribute("role", "status");
  form.append(
    field("Host", host),
    field("Action", action),
    field("Reason", reason),
    deadlineField,
    submit,
  );
  requestSection.append(
    node("h3", "Request a host action"),
    node(
      "p",
      "Requests are recorded for the fleet operator. Host state changes after the operator applies them.",
    ),
    form,
    receipt,
  );

  panel.append(
    node("h3", "Fleet policy"),
    policy,
    revision,
    status,
    alertBanner,
    rows,
    requestSection,
  );

  let hasLoaded = false;

  async function refresh(signal: AbortSignal): Promise<void> {
    try {
      const response = await fetch(endpoint, { signal });
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as FleetPolicy;
      if (signal.aborted) return;
      policy.textContent = data.always_drain_before_update
        ? `Always drain before a host update. Give the host back after ${String(data.update_deadline_minutes)} minutes if jobs are still running.`
        : "";
      revision.textContent = `Signal ledger policy · ${data.signal_policy_hash ?? "Unavailable"}`;
      rows.replaceChildren(
        table(
          ["Host", "State", "Capacity", "Drain and rollout"],
          data.hosts.map((entry) => [
            entry.host,
            states[entry.state],
            capacityCell(entry),
            markerDetails(entry),
          ]),
        ),
      );
      const previousHost = host.value;
      host.replaceChildren(...data.hosts.map((entry) => option(entry.host, entry.host)));
      if (data.hosts.some((entry) => entry.host === previousHost)) {
        host.value = previousHost;
      }
      if (!hasLoaded) {
        deadline.value = String(data.update_deadline_minutes);
      }
      deadline.max = String(data.max_request_deadline_minutes);
      hasLoaded = true;
      requestSection.hidden = false;
      status.hidden = true;
      status.textContent = "";
      alertBanner.hidden = true;
    } catch {
      if (signal.aborted) return;
      status.hidden = true;
      alertBanner.hidden = false;
      alertText.textContent = hasLoaded
        ? "Fleet state could not be refreshed. Showing the last known snapshot."
        : "Fleet state could not be loaded.";
    }
  }

  async function submitRequest(): Promise<void> {
    if (submit.disabled) return;
    const target = host.value;
    const selectedAction: "drain" | "undrain" = action.value === "undrain" ? "undrain" : "drain";
    const trimmedReason = reason.value.trim();
    if (trimmedReason === "") {
      receipt.textContent = "Enter a reason for this request.";
      reason.focus();
      return;
    }
    submit.disabled = true;
    receipt.textContent = "Recording request…";
    try {
      const payload =
        selectedAction === "drain"
          ? {
              action: selectedAction,
              reason: trimmedReason,
              deadline_minutes: Math.trunc(deadline.valueAsNumber),
            }
          : { action: selectedAction, reason: trimmedReason };
      const response = await fetch(`${endpoint}/${encodeURIComponent(target)}/requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const detail = await readErrorDetail(response);
        receipt.textContent =
          detail !== null
            ? `Request rejected (${String(response.status)}): ${detail}`
            : `Could not confirm the request was recorded (HTTP ${String(response.status)}).`;
        return;
      }
      const record = (await response.json()) as Receipt;
      const expiry =
        record.expires_at === null ? "" : ` Deadline · ${formatDeadline(record.expires_at)}.`;
      receipt.textContent = `Request recorded for ${target} · ${record.id}.${expiry}`;
      reason.value = "";
      poller.triggerNow({ ignorePause: true });
    } catch {
      receipt.textContent = "Could not confirm the request was recorded.";
    } finally {
      submit.disabled = false;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitRequest();
  });
  const poller = createPoller({
    panel,
    intervalMs: 12_000,
    isPaused,
    run: refresh,
  });
  retryButton.addEventListener("click", () => {
    poller.triggerNow({ abortInFlight: true, ignorePause: true });
  });
  return {
    notify(): void {
      poller.notify();
    },
  };
}
