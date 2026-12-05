import { fetchValidatedJson, readErrorDetail, readResponseJsonValidated } from "./api-validate";
import { fetchWithTimeout } from "./async-runtime";
import { renderLaneChip } from "./git-ops-chips";
import { node, option, table } from "./git-ops-dom";
import { createPoller } from "./git-ops-poller";
import { buildHostLaneViews } from "./git-ops-view";
import {
  ActionReceiptSchema,
  FleetPolicySchema,
  type FleetHostPayload,
  type FleetPolicyPayload,
} from "./git-ops/schemas";
import styles from "./git-ops.module.css";
import { parseDeployMode, renderDeployModeInline } from "./host-telemetry";
import { formatDateTime, fromUnixSeconds } from "./time";

export type FleetHost = FleetHostPayload;

const ENDPOINT = "/api/git-ops/fleet";
const STATES: Readonly<Record<FleetHostPayload["state"], string>> = {
  serving: "Serving",
  draining: "Draining",
  deploying: "Deploying",
  offline: "Offline",
  unknown: "Awaiting host policy telemetry",
};

const formatDeadline = (seconds: number): string => formatDateTime(fromUnixSeconds(seconds));

function appendDrainDetails(details: HTMLElement, drain: NonNullable<FleetHost["drain"]>): void {
  details.append(
    node("div", `Drain owner · ${drain.owner ?? "Unavailable"}`),
    node("div", `Reason · ${drain.reason ?? "Unavailable"}`),
    node(
      "div",
      `Deadline · ${drain.expires_at === null ? "Unavailable" : formatDeadline(drain.expires_at)}`,
    ),
  );
}

function appendDeployDetails(details: HTMLElement, deploy: NonNullable<FleetHost["deploy"]>): void {
  details.append(
    node("div", `Rollout step · ${deploy.step ?? "Unavailable"}`),
    node("div", `Ref · ${deploy.ref ?? "Unavailable"}`),
    node("div", `Lock owner · ${deploy.owner ?? "Unavailable"}`),
  );
}

function markerDetails(host: FleetHost): HTMLElement {
  const details = node("div");
  const deployMode = parseDeployMode(host.deploy_mode);
  const drainSynth = deployMode !== undefined && host.drain?.owner === "forge-deploy-mode";
  const deploySynth = deployMode !== undefined && host.deploy?.owner === "forge-deploy-mode";
  if (host.drain !== null && !drainSynth) appendDrainDetails(details, host.drain);
  if (host.deploy !== null && !deploySynth) appendDeployDetails(details, host.deploy);
  const deployModeNode = renderDeployModeInline(deployMode);
  if (deployModeNode !== null) details.append(deployModeNode);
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
  if (entry.lanes.length > 0) {
    const container = node("div");
    container.className = styles.opsFleetLanes;
    container.append(...buildHostLaneViews(entry.host, entry.lanes).map(renderLaneChip));
    return container;
  }
  if (entry.capacity === null || entry.busy === null || entry.queued === null) {
    return "Unavailable";
  }
  return `${String(entry.busy)}/${String(entry.capacity)} busy · ${String(entry.queued)} queued`;
}

function createConfirmBar(): {
  readonly confirmBar: HTMLElement;
  readonly confirmText: HTMLElement;
  readonly confirmProceed: HTMLButtonElement;
  readonly confirmCancel: HTMLButtonElement;
} {
  const confirmBar = node("div");
  confirmBar.className = styles.opsConfirmBar;
  confirmBar.setAttribute("role", "alertdialog");
  confirmBar.setAttribute("aria-label", "Confirm host drain request");
  confirmBar.hidden = true;
  const confirmText = node("span");
  const confirmActions = node("span");
  confirmActions.className = styles.opsConfirmActions;
  const confirmProceed = node("button", "Confirm drain");
  confirmProceed.type = "button";
  confirmProceed.className = styles.opsConfirmDanger;
  confirmProceed.dataset["opsAction"] = "confirm-drain";
  const confirmCancel = node("button", "Cancel");
  confirmCancel.type = "button";
  confirmCancel.dataset["opsAction"] = "cancel-drain";
  confirmActions.append(confirmProceed, confirmCancel);
  confirmBar.append(confirmText, confirmActions);
  return { confirmBar, confirmText, confirmProceed, confirmCancel };
}

function createActionForm(): {
  readonly section: HTMLElement;
  readonly form: HTMLFormElement;
  readonly host: HTMLSelectElement;
  readonly action: HTMLSelectElement;
  readonly reason: HTMLInputElement;
  readonly deadline: HTMLInputElement;
  readonly submit: HTMLButtonElement;
  readonly confirmBar: HTMLElement;
  readonly confirmText: HTMLElement;
  readonly confirmProceed: HTMLButtonElement;
  readonly confirmCancel: HTMLButtonElement;
  readonly receipt: HTMLElement;
} {
  const section = node("section");
  section.hidden = true;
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
  const confirm = createConfirmBar();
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
  section.append(
    node("h3", "Request a host action"),
    node(
      "p",
      "Requests are recorded for the fleet operator. Host state changes after the operator applies them.",
    ),
    form,
    confirm.confirmBar,
    receipt,
  );
  return { section, form, host, action, reason, deadline, submit, ...confirm, receipt };
}

function renderPolicyTable(data: FleetPolicyPayload): HTMLElement {
  return table(
    ["Host", "State", "Capacity", "Drain and rollout"],
    data.hosts.map((entry) => [
      entry.host,
      STATES[entry.state],
      capacityCell(entry),
      markerDetails(entry),
    ]),
  );
}

export interface FleetPolicyOptions {
  readonly isPaused?: () => boolean;
}

export interface FleetPolicyHandle {
  notify(): void;
}

class FleetPolicyController implements FleetPolicyHandle {
  private readonly policy = node("p");
  private readonly revision = node("p");
  private readonly status = node("p", "Loading fleet policy…");
  private readonly alertBanner = node("div");
  private readonly alertText = node("span");
  private readonly rows = node("div");
  private readonly controls = createActionForm();
  private readonly poller: ReturnType<typeof createPoller>;
  private hasLoaded = false;

  constructor(panel: HTMLElement, options?: FleetPolicyOptions) {
    const isPaused = options?.isPaused ?? ((): boolean => false);
    this.revision.className = styles.opsStatus;
    this.status.className = styles.opsStatus;
    this.status.setAttribute("role", "status");
    this.alertBanner.className = styles.opsAlert;
    this.alertBanner.setAttribute("role", "alert");
    this.alertBanner.hidden = true;
    const retryButton = node("button", "Retry");
    retryButton.type = "button";
    this.alertBanner.append(this.alertText, retryButton);
    panel.dataset["opsRegion"] = "fleet";
    panel.append(
      node("h3", "Fleet policy"),
      this.policy,
      this.revision,
      this.status,
      this.alertBanner,
      this.rows,
      this.controls.section,
    );
    const hideConfirm = (): void => {
      this.controls.confirmBar.hidden = true;
      this.controls.confirmText.textContent = "";
    };
    for (const control of [
      this.controls.host,
      this.controls.action,
      this.controls.reason,
      this.controls.deadline,
    ]) {
      control.addEventListener("input", hideConfirm);
      control.addEventListener("change", hideConfirm);
    }
    this.controls.confirmCancel.addEventListener("click", () => {
      hideConfirm();
      this.controls.receipt.textContent = "Drain request cancelled.";
      this.controls.submit.focus();
    });
    this.controls.confirmProceed.addEventListener("click", () => {
      hideConfirm();
      void this.submitRequest(true);
    });
    this.controls.form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.submitRequest(false);
    });
    this.poller = createPoller({
      panel,
      intervalMs: 12_000,
      isPaused,
      run: (signal) => this.refresh(signal),
    });
    retryButton.addEventListener("click", () => {
      this.poller.triggerNow({ abortInFlight: true, ignorePause: true });
    });
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    try {
      const data = await fetchValidatedJson(ENDPOINT, FleetPolicySchema, { signal }, ENDPOINT);
      if (signal.aborted) return;
      this.policy.textContent = data.always_drain_before_update
        ? `Always drain before a host update. Give the host back after ${String(data.update_deadline_minutes)} minutes if jobs are still running.`
        : "";
      this.revision.textContent = `Signal ledger policy · ${data.signal_policy_hash ?? "Unavailable"}`;
      this.rows.replaceChildren(renderPolicyTable(data));
      const previousHost = this.controls.host.value;
      this.controls.host.replaceChildren(
        ...data.hosts.map((entry) => option(entry.host, entry.host)),
      );
      if (data.hosts.some((entry) => entry.host === previousHost)) {
        this.controls.host.value = previousHost;
      }
      if (!this.hasLoaded) this.controls.deadline.value = String(data.update_deadline_minutes);
      this.controls.deadline.max = String(data.max_request_deadline_minutes);
      this.hasLoaded = true;
      this.controls.section.hidden = false;
      this.status.hidden = true;
      this.status.textContent = "";
      this.alertBanner.hidden = true;
    } catch {
      if (signal.aborted) return;
      this.status.hidden = true;
      this.alertBanner.hidden = false;
      this.alertText.textContent = this.hasLoaded
        ? "Fleet state could not be refreshed. Showing the last known snapshot."
        : "Fleet state could not be loaded.";
    }
  }

  private async submitRequest(confirmed: boolean): Promise<void> {
    if (this.controls.submit.disabled) return;
    const target = this.controls.host.value;
    const selectedAction = this.controls.action.value === "undrain" ? "undrain" : "drain";
    const trimmedReason = this.controls.reason.value.trim();
    if (trimmedReason === "") {
      this.controls.receipt.textContent = "Enter a reason for this request.";
      this.controls.reason.focus();
      return;
    }
    const deadlineMinutes = Math.trunc(this.controls.deadline.valueAsNumber);
    if (selectedAction === "drain" && !confirmed) {
      this.controls.confirmText.textContent = `Confirm draining ${target} (${String(deadlineMinutes)}m deadline · "${trimmedReason}")?`;
      this.controls.confirmBar.hidden = false;
      this.controls.confirmProceed.focus();
      return;
    }
    this.controls.confirmBar.hidden = true;
    this.controls.submit.disabled = true;
    this.controls.receipt.textContent = "Recording request…";
    try {
      const payload =
        selectedAction === "drain"
          ? {
              action: selectedAction,
              reason: trimmedReason,
              deadline_minutes: deadlineMinutes,
            }
          : { action: selectedAction, reason: trimmedReason };
      const response = await fetchWithTimeout(
        `${ENDPOINT}/${encodeURIComponent(target)}/requests`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      if (!response.ok) {
        const detail = await readErrorDetail(response);
        this.controls.receipt.textContent =
          detail !== null
            ? `Request rejected (${String(response.status)}): ${detail}`
            : `Could not confirm the request was recorded (HTTP ${String(response.status)}).`;
        return;
      }
      const record = await readResponseJsonValidated(
        response,
        ActionReceiptSchema,
        `${ENDPOINT}/requests`,
      );
      const expiry =
        record.expires_at === null ? "" : ` Deadline · ${formatDeadline(record.expires_at)}.`;
      this.controls.receipt.textContent = `Request recorded for ${target} · ${record.id}.${expiry}`;
      this.controls.reason.value = "";
      this.poller.triggerNow({ ignorePause: true });
    } catch {
      this.controls.receipt.textContent = "Could not confirm the request was recorded.";
    } finally {
      this.controls.submit.disabled = false;
    }
  }

  notify(): void {
    this.poller.notify();
  }
}

export function mountFleetPolicy(
  panel: HTMLElement,
  options?: FleetPolicyOptions,
): FleetPolicyHandle {
  return new FleetPolicyController(panel, options);
}
