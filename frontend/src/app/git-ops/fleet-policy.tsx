// Git Ops "Fleet policy": the policy summary, the host table and the form that
// records a drain or undo-drain request for the fleet operator.
import {
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type SubmitEvent,
} from "react";

import styles from "../../git-ops.module.css";
import type { FleetPolicyPayload } from "../../git-ops/schemas";
import { FleetTable } from "./fleet-table";

export type FleetAction = "drain" | "undrain";

/** What the form held when the user submitted it. */
export interface FleetRequest {
  readonly host: string;
  readonly action: FleetAction;
  readonly reason: string;
  readonly deadlineMinutes: number;
}

/** Where focus should go after a submit that did not send anything. */
export type SubmitOutcome = "sent" | "needs-reason" | "needs-confirmation" | "busy";

export interface FleetPolicyProps {
  /** The last snapshot that loaded, or null before the first one. */
  readonly data: FleetPolicyPayload | null;
  /** Shown when a load or refresh failed. */
  readonly alert: string | null;
  readonly action: FleetAction;
  /** The deadline the form starts with: the policy default from the first snapshot. */
  readonly initialDeadline: number;
  /** The question to confirm before a drain is sent, or null. */
  readonly confirmText: string | null;
  readonly receipt: string;
  readonly submitting: boolean;
  /** Changes after a request is recorded, which clears the reason field. */
  readonly formRevision: number;
  readonly onRetry: () => void;
  readonly onActionChange: (action: FleetAction) => void;
  /** The user edited the form, so a pending confirmation no longer applies. */
  readonly onEdit: () => void;
  readonly onSubmit: (request: FleetRequest, confirmed: boolean) => SubmitOutcome;
  readonly onCancelConfirm: () => void;
}

function Field(props: {
  readonly label: string;
  readonly hidden?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <label className={styles.opsActionField} hidden={props.hidden}>
      <span>{props.label}</span>
      {props.children}
    </label>
  );
}

function HostAndAction(props: {
  readonly data: FleetPolicyPayload;
  readonly action: FleetAction;
  readonly onActionChange: (action: FleetAction) => void;
}): ReactElement {
  return (
    <>
      <Field label="Host">
        <select name="host">
          {props.data.hosts.map((entry) => (
            <option key={entry.host} value={entry.host}>
              {entry.host}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Action">
        <select
          value={props.action}
          onChange={(event) => {
            props.onActionChange(event.currentTarget.value === "undrain" ? "undrain" : "drain");
          }}
        >
          <option value="drain">Drain</option>
          <option value="undrain">Undo drain</option>
        </select>
      </Field>
    </>
  );
}

function ReasonAndDeadline(props: {
  readonly data: FleetPolicyPayload;
  readonly isDrain: boolean;
  readonly initialDeadline: number;
}): ReactElement {
  return (
    <>
      <Field label="Reason">
        <input name="reason" required maxLength={240} placeholder="Reason (e.g. kernel update)" />
      </Field>
      <Field label="Deadline (minutes)" hidden={!props.isDrain}>
        <input
          name="deadline"
          type="number"
          min={1}
          max={props.data.max_request_deadline_minutes}
          step={1}
          required
          disabled={!props.isDrain}
          defaultValue={props.initialDeadline}
        />
      </Field>
    </>
  );
}

function control<T extends Element>(
  form: HTMLFormElement | null,
  name: string,
  type: abstract new () => T,
): T | null {
  const found = form?.elements.namedItem(name);
  return found instanceof type ? found : null;
}

function readRequest(form: HTMLFormElement | null, action: FleetAction): FleetRequest {
  const deadline = control(form, "deadline", HTMLInputElement);
  return {
    host: control(form, "host", HTMLSelectElement)?.value ?? "",
    action,
    reason: control(form, "reason", HTMLInputElement)?.value.trim() ?? "",
    deadlineMinutes: Math.trunc(deadline?.valueAsNumber ?? Number.NaN),
  };
}

const REQUEST_INTRO = (
  <>
    <h3>Request a host action</h3>
    <p>
      Requests are recorded for the fleet operator. Host state changes after the operator applies
      them.
    </p>
  </>
);

function RequestSection(
  props: FleetPolicyProps & { readonly data: FleetPolicyPayload },
): ReactElement {
  // The fields keep their own values; they are read when the form is sent.
  const form = useRef<HTMLFormElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const proceed = useRef<HTMLButtonElement>(null);

  // A recorded request clears the reason; the other fields keep their values.
  useLayoutEffect(() => {
    const reason = control(form.current, "reason", HTMLInputElement);
    if (reason !== null) reason.value = "";
  }, [props.formRevision]);

  const send = (confirmed: boolean): void => {
    const outcome = props.onSubmit(readRequest(form.current, props.action), confirmed);
    if (outcome === "needs-reason") control(form.current, "reason", HTMLInputElement)?.focus();
    if (outcome === "needs-confirmation") proceed.current?.focus();
  };

  return (
    <section>
      {REQUEST_INTRO}
      <form
        ref={form}
        className={styles.opsActionForm}
        onInput={props.onEdit}
        onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
          event.preventDefault();
          send(false);
        }}
      >
        <HostAndAction
          data={props.data}
          action={props.action}
          onActionChange={props.onActionChange}
        />
        <ReasonAndDeadline
          data={props.data}
          isDrain={props.action === "drain"}
          initialDeadline={props.initialDeadline}
        />
        <button ref={submit} type="submit" disabled={props.submitting}>
          Record request
        </button>
      </form>
      {/* Stays in the page, hidden, so focus can move to it at once. */}
      <div
        className={styles.opsConfirmBar}
        role="alertdialog"
        aria-label="Confirm host drain request"
        hidden={props.confirmText === null}
      >
        <span>{props.confirmText ?? ""}</span>
        <span className={styles.opsConfirmActions}>
          <button
            ref={proceed}
            type="button"
            className={styles.opsConfirmDanger}
            data-ops-action="confirm-drain"
            onClick={() => {
              send(true);
            }}
          >
            Confirm drain
          </button>
          <button
            type="button"
            data-ops-action="cancel-drain"
            onClick={() => {
              props.onCancelConfirm();
              submit.current?.focus();
            }}
          >
            Cancel
          </button>
        </span>
      </div>
      <p className={styles.opsStatus} role="status">
        {props.receipt}
      </p>
    </section>
  );
}

export function FleetPolicy(props: FleetPolicyProps): ReactElement {
  const { data, alert } = props;
  return (
    <>
      <h3>Fleet policy</h3>
      <p>
        {data?.always_drain_before_update === true
          ? `Always drain before a host update. Give the host back after ${String(data.update_deadline_minutes)} minutes if jobs are still running.`
          : ""}
      </p>
      <p className={styles.opsStatus}>
        {data === null ? "" : `Signal ledger policy · ${data.signal_policy_hash ?? "Unavailable"}`}
      </p>
      <p className={styles.opsStatus} role="status" hidden={data !== null || alert !== null}>
        {data === null && alert === null ? "Loading fleet policy…" : ""}
      </p>
      <div className={styles.opsAlert} role="alert" hidden={alert === null}>
        <span>{alert ?? ""}</span>
        <button type="button" onClick={props.onRetry}>
          Retry
        </button>
      </div>
      <div>{data !== null && <FleetTable data={data} />}</div>
      {data !== null && <RequestSection {...props} data={data} />}
    </>
  );
}
