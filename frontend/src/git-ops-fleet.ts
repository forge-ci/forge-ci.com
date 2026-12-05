// Git Ops "Fleet policy": loads the fleet snapshot, records host action
// requests, and renders both through the React view.
import { fetchValidatedJson, readErrorDetail, readResponseJsonValidated } from "./api-validate";
import {
  FleetPolicy,
  type FleetAction,
  type FleetPolicyProps,
  type FleetRequest,
  type SubmitOutcome,
} from "./app/git-ops/fleet-policy";
import { formatDeadline } from "./app/git-ops/fleet-table";
import { mountIsland, type Island } from "./app/island";
import { fetchWithTimeout } from "./async-runtime";
import { createPoller } from "./git-ops-poller";
import { ActionReceiptSchema, FleetPolicySchema, type FleetHostPayload } from "./git-ops/schemas";

export type FleetHost = FleetHostPayload;

const ENDPOINT = "/api/git-ops/fleet";

export interface FleetPolicyOptions {
  readonly isPaused?: () => boolean;
}

export interface FleetPolicyHandle {
  notify(): void;
  dispose(): void;
}

type ViewState = Pick<
  FleetPolicyProps,
  | "data"
  | "alert"
  | "action"
  | "initialDeadline"
  | "confirmText"
  | "receipt"
  | "submitting"
  | "formRevision"
>;

function requestBody(request: FleetRequest): string {
  return JSON.stringify(
    request.action === "drain"
      ? {
          action: request.action,
          reason: request.reason,
          deadline_minutes: request.deadlineMinutes,
        }
      : { action: request.action, reason: request.reason },
  );
}

class FleetPolicyController implements FleetPolicyHandle {
  private readonly view: Island<FleetPolicyProps>;
  private readonly poller: ReturnType<typeof createPoller>;
  private state: ViewState = {
    data: null,
    alert: null,
    action: "drain",
    initialDeadline: 0,
    confirmText: null,
    receipt: "",
    submitting: false,
    formRevision: 0,
  };

  constructor(panel: HTMLElement, options?: FleetPolicyOptions) {
    panel.dataset["opsRegion"] = "fleet";
    this.view = mountIsland(panel, FleetPolicy);
    this.render({});
    this.poller = createPoller({
      panel,
      intervalMs: 12_000,
      isPaused: options?.isPaused ?? ((): boolean => false),
      run: (signal) => this.refresh(signal),
    });
  }

  private render(patch: Partial<ViewState>): void {
    this.state = { ...this.state, ...patch };
    this.view.render({
      ...this.state,
      onRetry: () => {
        this.poller.triggerNow({ abortInFlight: true, ignorePause: true });
      },
      onActionChange: (action: FleetAction) => {
        this.render({ action, confirmText: null });
      },
      onEdit: () => {
        if (this.state.confirmText !== null) this.render({ confirmText: null });
      },
      onSubmit: (request, confirmed) => this.submit(request, confirmed),
      onCancelConfirm: () => {
        this.render({ confirmText: null, receipt: "Drain request cancelled." });
      },
    });
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    try {
      const data = await fetchValidatedJson(ENDPOINT, FleetPolicySchema, { signal }, ENDPOINT);
      if (signal.aborted) return;
      this.render({
        data,
        alert: null,
        initialDeadline:
          this.state.data === null ? data.update_deadline_minutes : this.state.initialDeadline,
      });
    } catch {
      if (signal.aborted) return;
      this.render({
        alert:
          this.state.data === null
            ? "Fleet state could not be loaded."
            : "Fleet state could not be refreshed. Showing the last known snapshot.",
      });
    }
  }

  private submit(request: FleetRequest, confirmed: boolean): SubmitOutcome {
    if (this.state.submitting) return "busy";
    if (request.reason === "") {
      this.render({ receipt: "Enter a reason for this request." });
      return "needs-reason";
    }
    if (request.action === "drain" && !confirmed) {
      this.render({
        confirmText: `Confirm draining ${request.host} (${String(request.deadlineMinutes)}m deadline · "${request.reason}")?`,
      });
      return "needs-confirmation";
    }
    this.render({ confirmText: null, submitting: true, receipt: "Recording request…" });
    void this.send(request);
    return "sent";
  }

  private async send(request: FleetRequest): Promise<void> {
    try {
      const response = await fetchWithTimeout(
        `${ENDPOINT}/${encodeURIComponent(request.host)}/requests`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody(request),
        },
      );
      if (!response.ok) {
        const detail = await readErrorDetail(response);
        this.render({
          submitting: false,
          receipt:
            detail !== null
              ? `Request rejected (${String(response.status)}): ${detail}`
              : `Could not confirm the request was recorded (HTTP ${String(response.status)}).`,
        });
        return;
      }
      const record = await readResponseJsonValidated(
        response,
        ActionReceiptSchema,
        `${ENDPOINT}/requests`,
      );
      const expiry =
        record.expires_at === null ? "" : ` Deadline · ${formatDeadline(record.expires_at)}.`;
      this.render({
        submitting: false,
        receipt: `Request recorded for ${request.host} · ${record.id}.${expiry}`,
        formRevision: this.state.formRevision + 1,
      });
      this.poller.triggerNow({ ignorePause: true });
    } catch {
      this.render({
        submitting: false,
        receipt: "Could not confirm the request was recorded.",
      });
    }
  }

  notify(): void {
    this.poller.notify();
  }

  dispose(): void {
    this.poller.dispose();
    this.view.unmount();
  }
}

export function mountFleetPolicy(
  panel: HTMLElement,
  options?: FleetPolicyOptions,
): FleetPolicyHandle {
  return new FleetPolicyController(panel, options);
}
