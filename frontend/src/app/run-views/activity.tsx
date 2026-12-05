// The live part of a run explorer page: fleet or job diagnostics, observed artifact
// transfers, connection status, the memory timeline's frame and the steps of a job.
import { memo, type ReactElement } from "react";

import type { ArtifactTransfer } from "../../run-views/artifact-transfers";
import { formatDateTime, formatDateTimeTooltip, parseUtcTimestampMs } from "../../time";
import { ArtifactTransferChips } from "./artifact-transfers";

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
      <h2>{title}</h2>
      <ol>
        {rows.map((row) => {
          const ms = parseUtcTimestampMs(row.ts);
          return (
            <li key={row.id}>
              <time dateTime={row.ts} title={ms === null ? undefined : formatDateTimeTooltip(ms)}>
                {ms === null ? row.ts : formatDateTime(ms)}
              </time>{" "}
              <span>{row.description}</span>
            </li>
          );
        })}
      </ol>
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
      <p role="status">{notice}</p>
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
      <h2>Steps</h2>
      <p hidden={steps.length > 0}>No step events observed.</p>
      <ul>
        {steps.map((step) => (
          <li key={step.number}>
            <a href={step.url}>{step.label}</a>
          </li>
        ))}
      </ul>
    </>
  );
});

const ObservedTransfers = memo(function ObservedTransfers(props: {
  readonly transfers: readonly ArtifactTransfer[];
}): ReactElement {
  return (
    <div
      className="artifact-transfers"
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
      <p role="status">{props.connection}</p>
      <p role="status">{props.notice}</p>
      {timeline !== null && (
        <>
          <figure>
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
