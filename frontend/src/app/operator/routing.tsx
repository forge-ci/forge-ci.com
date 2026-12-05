// The three routing sections of the operator console: active overrides, the form that
// records a command, and the audit of recorded commands.
import type { ReactElement } from "react";
import { useStore } from "zustand";

import type { AuditEntry } from "../../operator-schemas";
import { formatDateTime } from "../../time";
import { ErrorList } from "./error-list";
import {
  isActiveOverride,
  overrideTarget,
  timeRemaining,
  type RoutingState,
  type RoutingStore,
} from "./routing-store";

function Overrides(props: {
  readonly state: RoutingState;
  readonly onEnd: (entry: AuditEntry) => void;
}): ReactElement {
  const { commands, now, overrides } = props.state;
  const active =
    overrides === "ready" ? commands.filter((entry) => isActiveOverride(entry, now)) : [];
  const summary = {
    loading: "Loading routing overrides…",
    unavailable: "Current routing overrides unavailable.",
    ready:
      active.length > 0 ? "Temporary routing drift" : "No active overrides in the loaded audit.",
  }[overrides];
  return (
    <section aria-labelledby="drift-heading">
      <h2 id="drift-heading">Active routing overrides</h2>
      <p>Signal applies these temporary commands over the routing rules in GitHub.</p>
      <p id="override-state" className={active.length > 0 ? "drift" : undefined}>
        {summary}
      </p>
      <ul id="active-toggles">
        {active.map((entry) => (
          <li key={entry.id} id={`override-${String(entry.id)}`}>
            {`${overrideTarget(entry)} · ${timeRemaining(entry, now)}`}
            <button
              type="button"
              onClick={() => {
                props.onEnd(entry);
              }}
            >
              End override
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const REASON_ID = "reason";

/** Repository and lane of a "force hosted" command; a fleet drain has no scope. */
function ScopeFields({ state }: { readonly state: RoutingState }): ReactElement {
  const { form, setField } = state;
  const scoped = form.kind !== "drain";
  return (
    <fieldset id="routing-scope" hidden={!scoped} disabled={!scoped}>
      <legend>Routing scope</legend>
      <label htmlFor="repo">Repository (owner/name)</label>
      <input
        id="repo"
        name="repo"
        maxLength={160}
        value={form.repo}
        onChange={(event) => {
          setField({ repo: event.currentTarget.value });
        }}
      />
      <label htmlFor="lane">Lane (Signal policy class)</label>
      <input
        id="lane"
        name="lane"
        maxLength={100}
        value={form.lane}
        onChange={(event) => {
          setField({ lane: event.currentTarget.value });
        }}
      />
    </fieldset>
  );
}

function CommandFields({ state }: { readonly state: RoutingState }): ReactElement {
  const { form, setField } = state;
  return (
    <>
      <label htmlFor="kind">Toggle</label>
      <select
        id="kind"
        name="kind"
        value={form.kind}
        onChange={(event) => {
          setField({ kind: event.currentTarget.value === "drain" ? "drain" : "force_hosted" });
        }}
      >
        <option value="drain">Fleet drain</option>
        <option value="force_hosted">Force hosted</option>
      </select>
      <label htmlFor="enabled">Action</label>
      <select
        id="enabled"
        name="enabled"
        value={form.enabled}
        onChange={(event) => {
          setField({ enabled: event.currentTarget.value === "true" ? "true" : "false" });
        }}
      >
        <option value="true">Enable override</option>
        <option value="false">End override</option>
      </select>
      <ScopeFields state={state} />
      <label htmlFor={REASON_ID}>Reason</label>
      <input
        id={REASON_ID}
        name="reason"
        required
        maxLength={500}
        aria-describedby="toggle-errors"
        value={form.reason}
        onChange={(event) => {
          setField({ reason: event.currentTarget.value });
        }}
      />
      <label htmlFor="expires_ms">Expiry (local time)</label>
      <input
        id="expires_ms"
        name="expires_ms"
        type="datetime-local"
        required
        aria-describedby="toggle-errors"
        value={form.expiry}
        onChange={(event) => {
          setField({ expiry: event.currentTarget.value });
        }}
      />
    </>
  );
}

function CommandForm({ state }: { readonly state: RoutingState }): ReactElement {
  return (
    <section aria-labelledby="toggle-heading">
      <h2 id="toggle-heading">Record a routing command</h2>
      <form
        id="toggle-form"
        onSubmit={(event) => {
          event.preventDefault();
          void state.record();
        }}
      >
        <CommandFields state={state} />
        <ErrorList id="toggle-errors" errors={state.formErrors} />
        <button id="record-toggle" type="submit" disabled={state.recording}>
          Record command
        </button>
        <p id="toggle-result" role="status">
          {state.formResult}
        </p>
      </form>
    </section>
  );
}

function auditLine(entry: AuditEntry): string {
  return [
    formatDateTime(entry.created_ms),
    `${entry.enabled ? "Enabled" : "Ended"} ${overrideTarget(entry)}`,
    entry.actor,
    entry.reason,
    `Expires ${formatDateTime(entry.expires_ms)}`,
  ].join(" · ");
}

function Audit({ state }: { readonly state: RoutingState }): ReactElement {
  const { cursor } = state;
  return (
    <section aria-labelledby="audit-heading">
      <h2 id="audit-heading">Routing audit</h2>
      <p id="audit-state" role="status">
        {state.auditMessage}
      </p>
      <ol id="audit-entries">
        {state.commands.map((entry) => (
          <li key={entry.id}>{auditLine(entry)}</li>
        ))}
      </ol>
      <button
        id="older-audit"
        type="button"
        hidden={cursor === null}
        disabled={state.loading}
        onClick={() => {
          if (cursor !== null) void state.loadAudit(cursor);
        }}
      >
        Load earlier commands
      </button>
    </section>
  );
}

export function RoutingSections({ store }: { readonly store: RoutingStore }): ReactElement {
  const state = useStore(store);
  return (
    <>
      <Overrides
        state={state}
        onEnd={(entry) => {
          state.prepareEnd(entry);
          document.getElementById(REASON_ID)?.focus();
        }}
      />
      <CommandForm state={state} />
      <Audit state={state} />
    </>
  );
}
