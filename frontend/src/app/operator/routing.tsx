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
import {
  Button,
  Fieldset,
  H2,
  Input,
  Label,
  Legend,
  Li,
  Ol,
  P,
  Section,
  Select,
  Ul,
} from "../ui/document";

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
    <Section aria-labelledby="drift-heading">
      <H2 id="drift-heading">Active routing overrides</H2>
      <P>Signal applies these temporary commands over the routing rules in GitHub.</P>
      <P id="override-state" className={active.length > 0 ? "text-slate-warn-soft" : undefined}>
        {summary}
      </P>
      <Ul id="active-toggles">
        {active.map((entry) => (
          <Li key={entry.id} id={`override-${String(entry.id)}`}>
            {`${overrideTarget(entry)} · ${timeRemaining(entry, now)}`}
            <Button
              type="button"
              onClick={() => {
                props.onEnd(entry);
              }}
            >
              End override
            </Button>
          </Li>
        ))}
      </Ul>
    </Section>
  );
}

const REASON_ID = "reason";

/** Repository and lane of a "force hosted" command; a fleet drain has no scope. */
function ScopeFields({ state }: { readonly state: RoutingState }): ReactElement {
  const { form, setField } = state;
  const scoped = form.kind !== "drain";
  return (
    <Fieldset id="routing-scope" hidden={!scoped} disabled={!scoped}>
      <Legend>Routing scope</Legend>
      <Label htmlFor="repo">Repository (owner/name)</Label>
      <Input
        id="repo"
        name="repo"
        maxLength={160}
        value={form.repo}
        onChange={(event) => {
          setField({ repo: event.currentTarget.value });
        }}
      />
      <Label htmlFor="lane">Lane (Signal policy class)</Label>
      <Input
        id="lane"
        name="lane"
        maxLength={100}
        value={form.lane}
        onChange={(event) => {
          setField({ lane: event.currentTarget.value });
        }}
      />
    </Fieldset>
  );
}

function CommandFields({ state }: { readonly state: RoutingState }): ReactElement {
  const { form, setField } = state;
  return (
    <>
      <Label htmlFor="kind">Toggle</Label>
      <Select
        id="kind"
        name="kind"
        value={form.kind}
        onChange={(event) => {
          setField({ kind: event.currentTarget.value === "drain" ? "drain" : "force_hosted" });
        }}
      >
        <option value="drain">Fleet drain</option>
        <option value="force_hosted">Force hosted</option>
      </Select>
      <Label htmlFor="enabled">Action</Label>
      <Select
        id="enabled"
        name="enabled"
        value={form.enabled}
        onChange={(event) => {
          setField({ enabled: event.currentTarget.value === "true" ? "true" : "false" });
        }}
      >
        <option value="true">Enable override</option>
        <option value="false">End override</option>
      </Select>
      <ScopeFields state={state} />
      <Label htmlFor={REASON_ID}>Reason</Label>
      <Input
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
      <Label htmlFor="expires_ms">Expiry (local time)</Label>
      <Input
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
    <Section aria-labelledby="toggle-heading">
      <H2 id="toggle-heading">Record a routing command</H2>
      <form
        id="toggle-form"
        onSubmit={(event) => {
          event.preventDefault();
          void state.record();
        }}
      >
        <CommandFields state={state} />
        <ErrorList id="toggle-errors" errors={state.formErrors} />
        <Button id="record-toggle" type="submit" disabled={state.recording}>
          Record command
        </Button>
        <P id="toggle-result" role="status">
          {state.formResult}
        </P>
      </form>
    </Section>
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
    <Section aria-labelledby="audit-heading">
      <H2 id="audit-heading">Routing audit</H2>
      <P id="audit-state" role="status">
        {state.auditMessage}
      </P>
      <Ol id="audit-entries">
        {state.commands.map((entry) => (
          <Li key={entry.id}>{auditLine(entry)}</Li>
        ))}
      </Ol>
      <Button
        id="older-audit"
        type="button"
        hidden={cursor === null}
        disabled={state.loading}
        onClick={() => {
          if (cursor !== null) void state.loadAudit(cursor);
        }}
      >
        Load earlier commands
      </Button>
    </Section>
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
