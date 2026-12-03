import { node, option, table } from "./git-ops-dom";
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
  result.append(node("span", label), input);
  return result;
}

export function mountFleetPolicy(panel: HTMLElement): void {
  const policy = node("p");
  const revision = node("p");
  revision.className = "ops-status";
  const status = node("p", "Loading fleet policy…");
  status.setAttribute("role", "status");
  const rows = node("div");
  const form = node("form");
  form.className = "ops-filters";
  form.hidden = true;
  const host = node("select");
  const action = node("select");
  action.append(option("drain", "Drain"), option("undrain", "Undo drain"));
  const reason = node("input");
  reason.required = true;
  reason.maxLength = 240;
  const deadline = node("input");
  deadline.type = "number";
  deadline.min = "1";
  deadline.required = true;
  const deadlineField = field("Deadline (minutes)", deadline);
  action.addEventListener("change", () => {
    deadline.disabled = action.value !== "drain";
    deadlineField.hidden = deadline.disabled;
  });
  const submit = node("button", "Record request");
  submit.type = "submit";
  const receipt = node("p");
  receipt.setAttribute("role", "status");
  form.append(
    field("Host", host),
    field("Action", action),
    field("Reason", reason),
    deadlineField,
    submit,
  );
  panel.append(
    node("h3", "Fleet policy"),
    policy,
    revision,
    status,
    rows,
    node("h3", "Request a host action"),
    node(
      "p",
      "Requests are recorded for the fleet operator. Host state changes after the operator applies them.",
    ),
    form,
    receipt,
  );

  let loading = false;
  async function refresh(): Promise<void> {
    if (panel.hasAttribute("hidden") || loading) return;
    loading = true;
    try {
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as FleetPolicy;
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
            entry.capacity === null
              ? "Unavailable"
              : `${String(entry.busy)}/${String(entry.capacity)} busy · ${String(entry.queued)} queued`,
            markerDetails(entry),
          ]),
        ),
      );
      if (form.hasAttribute("hidden")) {
        host.replaceChildren(...data.hosts.map((entry) => option(entry.host, entry.host)));
        deadline.value = String(data.update_deadline_minutes);
        form.hidden = false;
      }
      deadline.max = String(data.max_request_deadline_minutes);
      status.textContent = "";
    } catch {
      rows.replaceChildren();
      status.textContent = "Fleet state could not be refreshed. Retrying…";
    } finally {
      loading = false;
    }
  }

  async function submitRequest(): Promise<void> {
    if (submit.disabled) return;
    const target = host.value;
    const request = { action: action.value, reason: reason.value.trim() };
    if (request.reason === "") {
      receipt.textContent = "Enter a reason for this request.";
      reason.focus();
      return;
    }
    submit.disabled = true;
    receipt.textContent = "Recording request…";
    try {
      const response = await fetch(`${endpoint}/${encodeURIComponent(target)}/requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          request.action === "drain"
            ? { ...request, deadline_minutes: deadline.valueAsNumber }
            : request,
        ),
      });
      if (!response.ok) throw new Error(String(response.status));
      const record = (await response.json()) as Receipt;
      const expiry =
        record.expires_at === null ? "" : ` Deadline · ${formatDeadline(record.expires_at)}.`;
      receipt.textContent = `Request recorded for ${target} · ${record.id}.${expiry}`;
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
  new MutationObserver(() => void refresh()).observe(panel, {
    attributes: true,
    attributeFilter: ["hidden"],
  });
  const onVisibilityChange = (): void => {
    if (!panel.isConnected) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (document.visibilityState === "visible") void refresh();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  const pollTimer = window.setInterval(() => {
    if (!panel.isConnected) {
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      return;
    }
    if (document.visibilityState === "visible") void refresh();
  }, 12_000);
  void refresh();
}
