// The Active and Completed attestation tables. Each row opens an inspector below it.
import type { ReactElement, ReactNode } from "react";

import {
  type ActiveEntry,
  isOverTypical,
  type LatencyBaselineIndex,
  type MergedCompletedRow,
  shortSession,
  stageDisplayLabel,
} from "../../attestation-model";
import { duration, pct } from "../../format";
import { cn } from "../cn";
import { EMPTY, EMPTY_FAILED, SCROLL } from "../ui/dashboard";
import { DurationBar, InspectCell, RefCell, RepoCell, StageMicroBar, TimeCell } from "./cells";
import { ActiveInspector, CompletedInspector } from "./inspectors";
import {
  BADGE,
  CELL_STACK,
  CELL_SUB,
  MONO,
  NUM,
  PANEL_DESC,
  PANEL_HEAD,
  PANEL_TITLE,
  ROW,
  ROW_SELECTED,
  ROW_TONE,
  TD,
  TD_LABEL,
  TH,
} from "./styles";
import {
  activeBaselineMs,
  completedBaselineMs,
  completedRowTone,
  outcomeBadge,
} from "./tables-model";

/** Open rows and stderr-only viewers, keyed `active:<key>` or `recent:<key>`. */
export interface RowState {
  readonly expanded: ReadonlySet<string>;
  readonly stderrOnly: ReadonlySet<string>;
  readonly onToggleRow: (rowKey: string) => void;
  readonly onStderrOnly: (rowKey: string, stderrOnly: boolean) => void;
}

function Panel(props: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <>
      <div className={PANEL_HEAD}>
        <div className="min-w-0">
          <h3 className={PANEL_TITLE}>{props.title}</h3>
          <p className={PANEL_DESC}>{props.description}</p>
        </div>
      </div>
      {props.children}
    </>
  );
}

function Empty(props: { readonly text: string; readonly failed?: boolean }): ReactElement {
  return (
    <p className={props.failed === true ? EMPTY_FAILED : EMPTY} role="status">
      {props.text}
    </p>
  );
}

function Table(props: {
  readonly columns: readonly string[];
  readonly children: ReactNode;
}): ReactElement {
  return (
    <div className={SCROLL} data-ui="scroll">
      <table className="w-full min-w-[760px] border-collapse text-[12.5px] compact:min-w-0">
        <thead className="compact:hidden">
          <tr>
            {props.columns.map((column) => (
              <th key={column} className={TH}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="compact:flex compact:flex-col compact:gap-2.5">{props.children}</tbody>
      </table>
    </div>
  );
}

const STATUS_CELL = `${TD} compact:col-start-1 compact:row-start-1`;
const REPO_CELL = `${TD} compact:col-span-full compact:row-start-2`;
const LABELLED_CELL = `${TD} ${TD_LABEL}`;
const TIME_CELL = `${TD} ${TD_LABEL} ${NUM}`;
const WIDE_CELL = `${TD} ${TD_LABEL} compact:col-span-full`;

function Stack(props: { readonly children: ReactNode }): ReactElement {
  return <div className={CELL_STACK}>{props.children}</div>;
}

function ActionCell(props: {
  readonly action: string;
  readonly session: string | undefined;
}): ReactElement {
  return (
    <td className={LABELLED_CELL} data-label="Action">
      <Stack>
        <span className="font-medium whitespace-nowrap">{props.action}</span>
        {props.session !== undefined && (
          <code className={`${MONO} ${CELL_SUB}`} title={`Session ${props.session}`}>
            {shortSession(props.session)}
          </code>
        )}
      </Stack>
    </td>
  );
}

function WorkerCell(props: {
  readonly worker: string;
  readonly detail: string | undefined;
}): ReactElement {
  return (
    <td className={`${LABELLED_CELL} whitespace-nowrap`} data-label="Worker">
      <Stack>
        <span className="whitespace-nowrap">{props.worker}</span>
        {props.detail !== undefined && (
          <span className={`text-[11px] ${CELL_SUB}`}>{props.detail}</span>
        )}
      </Stack>
    </td>
  );
}

function DetailRow(props: {
  readonly columns: number;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <tr
      className="compact:block compact:overflow-hidden compact:rounded-lg compact:border compact:border-line"
      data-attest="detail-row"
    >
      <td
        className="border-b border-line bg-page px-3.5 py-3 text-left align-middle compact:block compact:border-0 compact:p-2.5"
        colSpan={props.columns}
      >
        {props.children}
      </td>
    </tr>
  );
}

const ACTIVE_COLUMNS = [
  "Stage",
  "Repository / Crate",
  "Ref / Commit",
  "Action",
  "Worker",
  "Started",
  "Elapsed vs p50",
  "Output",
];

function ActiveRow(props: {
  readonly entry: ActiveEntry;
  readonly baselineMs: number | null;
  readonly rows: RowState;
}): ReactElement {
  const { entry, baselineMs, rows } = props;
  const req = entry.request;
  const rowKey = `active:${entry.key}`;
  const open = rows.expanded.has(rowKey);
  const tail = req.outputTail ?? [];
  const slot = req.slot === undefined ? "" : `slot ${String(req.slot)} · `;
  return (
    <>
      <tr
        className={cn(ROW, ROW_TONE[isOverTypical(entry.elapsedMs, baselineMs) ? "slow" : "plain"])}
        data-attest-row={rowKey}
      >
        <td className={STATUS_CELL} data-label="Stage">
          <div className="inline-flex items-center gap-2 whitespace-nowrap">
            <span className={BADGE.active}>{stageDisplayLabel(req.stage)}</span>
            {req.stageElapsedS !== undefined && (
              <span className="text-[11.5px] text-ink-secondary tabular-nums">
                {duration(req.stageElapsedS)}
              </span>
            )}
          </div>
        </td>
        <td className={REPO_CELL} data-label="Repository">
          <RepoCell repo={req.repo} crate={req.crate} target={req.target} fallback={req.command} />
        </td>
        <td className={LABELLED_CELL} data-label="Ref">
          <RefCell branch={req.branch} commit={req.commit} kind={req.kind} />
        </td>
        <ActionCell action={req.action ?? "attestation"} session={req.session} />
        <WorkerCell worker={entry.hostLabel} detail={`${slot}CPU ${pct(req.cpuPct)}`} />
        <td className={TIME_CELL} data-label="Started">
          <TimeCell unixMs={entry.startedAtMs} />
        </td>
        <td className={WIDE_CELL} data-label="Elapsed">
          <DurationBar durationMs={entry.elapsedMs} baselineMs={baselineMs} />
        </td>
        <InspectCell
          open={open}
          lineCount={tail.length}
          stderrCount={tail.filter((line) => line.stream === "stderr").length}
          onToggle={() => {
            rows.onToggleRow(rowKey);
          }}
        />
      </tr>
      {open && (
        <DetailRow columns={ACTIVE_COLUMNS.length}>
          <ActiveInspector
            entry={entry}
            baselineMs={baselineMs}
            stderrOnly={rows.stderrOnly.has(rowKey)}
            onStderrOnly={(only) => {
              rows.onStderrOnly(rowKey, only);
            }}
          />
        </DetailRow>
      )}
    </>
  );
}

export interface ActiveTableProps {
  readonly all: readonly ActiveEntry[];
  readonly filtered: readonly ActiveEntry[];
  readonly workers: number;
  readonly reporting: number;
  readonly baselines: LatencyBaselineIndex;
  readonly rows: RowState;
}

function activeEmptyText(props: ActiveTableProps): string {
  if (props.all.length > 0) return "No active attestations match the current filters.";
  if (props.workers === 0) return "Waiting for worker fleet status…";
  return props.reporting === 0
    ? "No attestation workers are currently reporting live telemetry."
    : "No attestations are currently running.";
}

export function ActiveTable(props: ActiveTableProps): ReactElement {
  const { all, filtered } = props;
  return (
    <Panel
      title={`Active attestations (${String(filtered.length)})`}
      description={
        all.length === filtered.length
          ? `In-progress work across ${String(props.reporting)} of ${String(props.workers)} reporting workers.`
          : `Showing ${String(filtered.length)} of ${String(all.length)} active attestations (filtered).`
      }
    >
      {filtered.length === 0 ? (
        <Empty text={activeEmptyText(props)} />
      ) : (
        <Table columns={ACTIVE_COLUMNS}>
          {filtered.map((entry) => (
            <ActiveRow
              key={entry.key}
              entry={entry}
              baselineMs={activeBaselineMs(entry, props.baselines)}
              rows={props.rows}
            />
          ))}
        </Table>
      )}
    </Panel>
  );
}

const COMPLETED_COLUMNS = [
  "Outcome",
  "Repository / Crate",
  "Ref / Commit",
  "Action",
  "Worker",
  "Started",
  "Ended",
  "Duration vs p50",
  "Stage Split",
  "Output",
];

function CompletedRow(props: {
  readonly row: MergedCompletedRow;
  readonly baselineMs: number | null;
  readonly selected: boolean;
  readonly rows: RowState;
}): ReactElement {
  const { row, baselineMs, rows } = props;
  const rowKey = `recent:${row.key}`;
  const open = rows.expanded.has(rowKey);
  const badge = outcomeBadge(row);
  const tone = completedRowTone(row, isOverTypical(row.workerMs, baselineMs));
  return (
    <>
      <tr
        className={cn(ROW, ROW_TONE[tone ?? "plain"], props.selected && ROW_SELECTED)}
        data-attest-row={rowKey}
      >
        <td className={STATUS_CELL} data-label="Outcome">
          <Stack>
            <span className={BADGE[badge.tone]} title={badge.title}>
              {badge.label}
            </span>
            {row.source === "worker" && <span className={BADGE.pending}>Syncing</span>}
          </Stack>
        </td>
        <td className={REPO_CELL} data-label="Repository">
          <RepoCell repo={row.repo} crate={row.crate} target={row.target} fallback={row.action} />
        </td>
        <td className={LABELLED_CELL} data-label="Ref">
          <RefCell branch={row.branch} commit={row.commit} />
        </td>
        <ActionCell action={row.action} session={row.session} />
        <WorkerCell
          worker={row.worker}
          detail={row.slot === null ? undefined : `slot ${String(row.slot)}`}
        />
        <td className={TIME_CELL} data-label="Started">
          <TimeCell unixMs={row.startedAtMs} />
        </td>
        <td className={TIME_CELL} data-label="Ended">
          <TimeCell unixMs={row.finishedAtMs} />
        </td>
        <td className={WIDE_CELL} data-label="Duration">
          <DurationBar durationMs={row.workerMs} baselineMs={baselineMs} />
        </td>
        <td className={WIDE_CELL} data-label="Stages">
          <StageMicroBar row={row} />
        </td>
        <InspectCell
          open={open}
          lineCount={row.outputTail.length}
          stderrCount={row.outputTail.filter((line) => line.stream === "stderr").length}
          onToggle={() => {
            rows.onToggleRow(rowKey);
          }}
        />
      </tr>
      {open && (
        <DetailRow columns={COMPLETED_COLUMNS.length}>
          <CompletedInspector
            row={row}
            baselineMs={baselineMs}
            stderrOnly={rows.stderrOnly.has(rowKey)}
            onStderrOnly={(only) => {
              rows.onStderrOnly(rowKey, only);
            }}
          />
        </DetailRow>
      )}
    </>
  );
}

export interface CompletedTableProps {
  readonly all: readonly MergedCompletedRow[];
  readonly filtered: readonly MergedCompletedRow[];
  readonly statsKind: "loading" | "ok" | "error";
  /** Completions in the 24h window; the table lists only the most recent. */
  readonly totalWindow: number;
  readonly baselines: LatencyBaselineIndex;
  /** Key of the row selected in the duration chart. */
  readonly selectedKey: string | null;
  readonly rows: RowState;
}

function completedEmpty(props: CompletedTableProps): ReactElement | null {
  if (props.all.length === 0 && props.statsKind === "loading") {
    return <Empty text="Loading 24-hour attestation statistics…" />;
  }
  if (props.all.length === 0 && props.statsKind === "error") {
    return <Empty text="Attestation statistics are unavailable from Signal." failed />;
  }
  if (props.filtered.length > 0) return null;
  return (
    <Empty
      text={
        props.all.length > 0
          ? "No completed attestations match the current filters."
          : "No completed attestations in this 24-hour period."
      }
    />
  );
}

export function CompletedTable(props: CompletedTableProps): ReactElement {
  const { filtered, totalWindow } = props;
  const ofTotal = totalWindow > filtered.length ? ` of ${String(totalWindow)}` : "";
  return (
    <Panel
      title={`Completed attestations · Last 24 hours (${String(filtered.length)}${ofTotal})`}
      description="Authoritative 24h completions from Signal merged with worker stdout/stderr snapshots. Baseline marker shows 24h p50."
    >
      {completedEmpty(props) ?? (
        <Table columns={COMPLETED_COLUMNS}>
          {filtered.map((row) => (
            <CompletedRow
              key={row.key}
              row={row}
              baselineMs={completedBaselineMs(row, props.baselines)}
              selected={props.selectedKey === row.key}
              rows={props.rows}
            />
          ))}
        </Table>
      )}
    </Panel>
  );
}
