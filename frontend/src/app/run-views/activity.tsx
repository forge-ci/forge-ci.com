// The live part of a run explorer page: fleet or job diagnostics, observed artifact
// transfers, connection status, the memory timeline's frame and the steps of a job.
import { memo, type ReactElement } from "react";

import type { ArtifactTransfer } from "../../run-views/artifact-transfers";
import { formatDateTime, formatDateTimeTooltip, parseUtcTimestampMs } from "../../time";
import { ArtifactTransferChips, TRANSFER_STRIP } from "./artifact-transfers";
import { A, H2, Li, Ol, P, Ul } from "../ui/document";

/** One event worth telling an operator about. */
export interface DiagnosticRow {
  /** The event's id in the feed. */
  readonly id: string;
  /** Wire timestamp of the event. */
  readonly ts: string;
  readonly description: string;
}

interface DiagnosticsProps {
  readonly title: string;
  /** Newest first. */
  readonly rows: readonly DiagnosticRow[];
}

/** Hidden until the first event arrives. */
const Diagnostics = memo(function Diagnostics({ title, rows }: DiagnosticsProps): ReactElement {
  return (
    <section hidden={rows.length === 0}>
      <H2>{title}</H2>
      <Ol>
        {rows.map((row) => {
          const ms = parseUtcTimestampMs(row.ts);
          return (
            <Li key={row.id}>
              <time dateTime={row.ts} title={ms === null ? undefined : formatDateTimeTooltip(ms)}>
                {ms === null ? row.ts : formatDateTime(ms)}
              </time>{" "}
              <span>{row.description}</span>
            </Li>
          );
        })}
      </Ol>
    </section>
  );
});

export interface OrgActivityProps {
  readonly rows: readonly DiagnosticRow[];
  /** Set when the feed could not replay everything. */
  readonly notice: string;
}

export function OrgActivity({ rows, notice }: OrgActivityProps): ReactElement {
  return (
    <>
      <Diagnostics title="Fleet activity" rows={rows} />
      <P role="status">{notice}</P>
    </>
  );
}

export interface StepLink {
  readonly number: number;
  /** Number, name and state, such as "2. Build · started". */
  readonly label: string;
  readonly url: string;
}

const Steps = memo(function Steps({
  steps,
}: {
  readonly steps: readonly StepLink[];
}): ReactElement {
  return (
    <>
      <H2>Steps</H2>
      <P hidden={steps.length > 0}>No step events observed.</P>
      <Ul>
        {steps.map((step) => (
          <Li key={step.number}>
            <A href={step.url}>{step.label}</A>
          </Li>
        ))}
      </Ul>
    </>
  );
});

const ObservedTransfers = memo(function ObservedTransfers(props: {
  readonly transfers: readonly ArtifactTransfer[];
}): ReactElement {
  return (
    <div
      className={TRANSFER_STRIP}
      aria-label="Observed artifact transfers"
      hidden={props.transfers.length === 0}
    >
      <ArtifactTransferChips transfers={props.transfers} />
    </div>
  );
});

export interface JobActivityProps {
  /** Newest first; `null` on a step page, which has no diagnostics. */
  readonly diagnostics: readonly DiagnosticRow[] | null;
  readonly transfers: readonly ArtifactTransfer[];
  readonly connection: string;
  readonly notice: string;
  /** The memory timeline and the steps; `null` on a step page. */
  readonly timeline: {
    readonly memorySummary: string;
    readonly steps: readonly StepLink[];
  } | null;
  /** Receives the element the memory chart is drawn into. */
  readonly onChartHost: (host: HTMLElement | null) => void;
}

export function JobActivity(props: JobActivityProps): ReactElement {
  const { diagnostics, timeline, onChartHost } = props;
  return (
    <>
      {diagnostics !== null && <Diagnostics title="Job activity" rows={diagnostics} />}
      <ObservedTransfers transfers={props.transfers} />
      <P role="status">{props.connection}</P>
      <P role="status">{props.notice}</P>
      {timeline !== null && (
        <>
          <figure className="my-4 overflow-x-auto">
            <figcaption>{timeline.memorySummary}</figcaption>
            <div
              ref={(host) => {
                onChartHost(host);
              }}
            />
          </figure>
          <Steps steps={timeline.steps} />
        </>
      )}
    </>
  );
}
