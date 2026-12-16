// Git Ops "Fleet policy": the policy summary, the host table and the form that
// records a drain or undo-drain request for the fleet operator.
import {
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type SubmitEvent,
} from "react";

import type { FleetPolicyPayload } from "../../git-ops/schemas";
import type { StaticLaneStatus } from "../../host-telemetry";
import { cn } from "../cn";
import { alertClass } from "../hosts/telemetry-ui";
import {
  GRADUATION_DOC_LABEL,
  GRADUATION_DOC_URL,
  isReadyForDynamicJit,
  safeInstallUrl,
  StaticBadge,
  StaticStatusPill,
  staticLaneTooltip,
} from "../ui/static-lane";
import { FleetTable, hostStaticLanes } from "./fleet-table";
import { styles } from "./styles";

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
    <label
      className={cn(styles.actionField, props.hidden === true ? "hidden" : "flex")}
      hidden={props.hidden}
    >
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
        <select name="host" className={styles.control}>
          {props.data.hosts.map((entry) => (
            <option key={entry.host} value={entry.host}>
              {entry.host}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Action">
        <select
          className={styles.control}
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
        <input
          name="reason"
          className={styles.reasonInput}
          required
          maxLength={240}
          placeholder="Reason (e.g. kernel update)"
        />
      </Field>
      <Field label="Deadline (minutes)" hidden={!props.isDrain}>
        <input
          name="deadline"
          className={styles.control}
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
    <h3 className={styles.h3}>Request a host action</h3>
    <p className={styles.paragraph}>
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
        className={styles.actionForm}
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
        <button ref={submit} type="submit" className={styles.control} disabled={props.submitting}>
          Record request
        </button>
      </form>
      {/* Stays in the page, hidden, so focus can move to it at once. */}
      <div
        className={cn(styles.confirmBar, props.confirmText === null ? "hidden" : "flex")}
        role="alertdialog"
        aria-label="Confirm host drain request"
        hidden={props.confirmText === null}
      >
        <span>{props.confirmText ?? ""}</span>
        <span className={styles.confirmActions}>
          <button
            ref={proceed}
            type="button"
            className={styles.confirmDanger}
            data-ops-action="confirm-drain"
            onClick={() => {
              send(true);
            }}
          >
            Confirm drain
          </button>
          <button
            type="button"
            className={styles.control}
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
      <p className={styles.statusLine} role="status">
        {props.receipt}
      </p>
    </section>
  );
}

function ConfigDriftBanner({
  drift,
}: {
  readonly drift: FleetPolicyPayload["config_drift"];
}): ReactElement | null {
  if (drift === null) return null;
  const drifted: string[] = [];
  if (drift.revision_drift) drifted.push("revision");
  if (drift.policy_hash_drift) drifted.push("policy hash");
  if (drift.knob_hash_drift) drifted.push("knob hash");
  if (drifted.length === 0) return null;
  return (
    <div className={alertClass("warn", "mb-3")} data-testid="fleet-config-drift" role="status">
      {`▲ Config drift detected across hosts: ${drifted.join(", ")}`}
    </div>
  );
}

interface HostStaticLaneEntry {
  readonly host: string;
  readonly lane: StaticLaneStatus;
}

function StaticLanesCallout({
  hosts,
}: {
  readonly hosts: FleetPolicyPayload["hosts"];
}): ReactElement | null {
  const entries: HostStaticLaneEntry[] = hosts.flatMap((entry) =>
    hostStaticLanes(entry).map((lane) => ({ host: entry.host, lane })),
  );
  if (entries.length === 0) return null;

  const needsAction = entries.some(
    ({ lane }) => lane.status === "unprovisioned" || isReadyForDynamicJit(lane.status),
  );
  const installUrl = safeInstallUrl(
    entries.find(({ lane }) => lane.install_url !== null)?.lane.install_url,
  );
  const boxClass = needsAction
    ? alertClass("warn", "mb-3 flex flex-col gap-1.5 text-[12px]")
    : "mb-3 flex flex-col gap-1.5 rounded-[8px] border border-line bg-surface px-3 py-2 text-[12px] text-ink-secondary";

  return (
    <div className={boxClass} data-testid="fleet-static-lanes-callout" role="status">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-ink">
          {needsAction
            ? "Static runner lanes ready for dynamic JIT graduation or App install"
            : "Static runner lanes active in fleet"}
        </span>
        <span className="inline-flex flex-wrap items-center gap-3 text-[11.5px]">
          <a
            href={installUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-active-ink underline underline-offset-2"
          >
            Install forge-quick-runners App
          </a>
          <a
            href={GRADUATION_DOC_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-active-ink underline underline-offset-2"
          >
            {GRADUATION_DOC_LABEL}
          </a>
        </span>
      </div>
      <ul className="flex flex-col gap-1">
        {entries.map(({ host, lane }) => {
          const tooltip = staticLaneTooltip(lane);
          return (
            <li
              key={`${host}:${lane.lane}`}
              className="flex flex-wrap items-center gap-1.5 text-[11.5px]"
            >
              <StaticBadge />
              <span className="font-semibold text-ink">{`${host} · ${lane.lane}`}</span>
              {lane.org !== null && <span className="text-ink-secondary">{`(${lane.org})`}</span>}
              <StaticStatusPill status={lane.status} title={tooltip} />
              {tooltip !== undefined && <span className="text-ink-secondary">{tooltip}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function FleetPolicy(props: FleetPolicyProps): ReactElement {
  const { data, alert } = props;
  return (
    <>
      <h3 className={styles.h3}>Fleet policy</h3>
      <p className={styles.paragraph}>
        {data?.always_drain_before_update === true
          ? `Always drain before a host update. Give the host back after ${String(data.update_deadline_minutes)} minutes if jobs are still running.`
          : ""}
      </p>
      <p className={styles.statusLine}>
        {data === null ? "" : `Signal ledger policy · ${data.signal_policy_hash ?? "Unavailable"}`}
      </p>
      {data !== null && <ConfigDriftBanner drift={data.config_drift} />}
      {data !== null && <StaticLanesCallout hosts={data.hosts} />}
      <p className={styles.statusLine} role="status" hidden={data !== null || alert !== null}>
        {data === null && alert === null ? "Loading fleet policy…" : ""}
      </p>
      <div
        className={cn(styles.alert, alert === null ? "hidden" : "flex")}
        role="alert"
        hidden={alert === null}
      >
        <span>{alert ?? ""}</span>
        <button type="button" className={styles.control} onClick={props.onRetry}>
          Retry
        </button>
      </div>
      <div>{data !== null && <FleetTable data={data} />}</div>
      {data !== null && <RequestSection {...props} data={data} />}
    </>
  );
}
