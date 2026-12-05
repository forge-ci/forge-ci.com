// The drawer under an open attestation row: attributes, stages and captured output.
import type { ReactElement } from "react";

import {
  type ActiveEntry,
  computeRowStages,
  GATE_STAGES,
  latency,
  type MergedCompletedRow,
  PAIRED_STAGES,
  ratioToBaseline,
  shortSha,
  stageTimingMs,
} from "../../attestation-model";
import { duration, pct } from "../../format";
import { cn } from "../cn";
import { AttrItem, TimestampStack } from "./cells";
import { OutputViewer } from "./output-viewer";
import { STAGE_FILL, SWATCH } from "./styles";
import { outcomeLabel } from "./tables-model";

const INSPECTOR = "flex flex-col gap-2.5";
/** Four columns, two on a tablet and one on a phone. */
const ATTR_GRID =
  "m-0 grid grid-cols-4 gap-x-4 gap-y-2.5 rounded-md border border-line bg-surface px-3.5 py-3 tablet:grid-cols-2 tablet:compact:grid-cols-[1fr]";
const ATTR_SPAN_2 = "col-span-2 compact:col-span-1";
const STEPPER = "m-0 flex list-none flex-wrap gap-1.5 p-0";
const STEP = "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px]";
const STEP_STATE = {
  unknown: "border-line bg-surface text-ink-muted",
  pending: "border-line bg-surface text-ink-muted",
  done: "border-[color-mix(in_srgb,var(--good)_40%,var(--border))] bg-surface text-ink",
  active:
    "border-series-1 bg-[color-mix(in_srgb,var(--series-1)_14%,var(--surface-1))] font-semibold text-ink",
} as const;
const STEP_TIME = "text-ink-secondary tabular-nums";

export interface InspectorOutputProps {
  readonly stderrOnly: boolean;
  readonly onStderrOnly: (stderrOnly: boolean) => void;
}

function withRatio(ms: number, baselineMs: number | null): string {
  const ratio = ratioToBaseline(ms, baselineMs);
  return ratio === null ? latency(ms) : `${latency(ms)} (${ratio.toFixed(1)}× p50)`;
}

type StepState = "unknown" | "done" | "active" | "pending";

function stepState(index: number, activeIndex: number): StepState {
  if (activeIndex < 0) return "unknown";
  if (index < activeIndex) return "done";
  return index === activeIndex ? "active" : "pending";
}

/** Where a running request is in its pipeline, with the time of each finished stage. */
function ActiveStepper({ entry }: { readonly entry: ActiveEntry }): ReactElement {
  const req = entry.request;
  const stages = req.kind === "gate" ? GATE_STAGES : PAIRED_STAGES;
  const { stage } = req;
  const activeIndex =
    stage === undefined ? -1 : stages.findIndex((spec) => spec.matchStages.includes(stage));
  return (
    <ol className={STEPPER} data-attest="stepper" aria-label="Active pipeline stages">
      {stages.map((spec, index) => {
        const state = stepState(index, activeIndex);
        const doneMs = stageTimingMs(req.timings, spec.id);
        const time =
          state === "done" && doneMs !== undefined
            ? latency(doneMs)
            : state === "active" && req.stageElapsedS !== undefined
              ? duration(req.stageElapsedS)
              : undefined;
        return (
          <li key={spec.id} className={`${STEP} ${STEP_STATE[state]}`} data-step={state}>
            <span>{spec.label}</span>
            {time !== undefined && <span className={STEP_TIME}>{time}</span>}
          </li>
        );
      })}
    </ol>
  );
}

export function ActiveInspector(
  props: InspectorOutputProps & {
    readonly entry: ActiveEntry;
    readonly baselineMs: number | null;
  },
): ReactElement {
  const { entry } = props;
  const req = entry.request;
  return (
    <div className={INSPECTOR} data-attest="inspector">
      <dl className={ATTR_GRID}>
        <AttrItem label="Repository">{req.repo ?? "—"}</AttrItem>
        <AttrItem label="Branch">{req.branch ?? "—"}</AttrItem>
        <AttrItem label="Commit" mono title={req.commit}>
          {req.commit === undefined ? "—" : shortSha(req.commit)}
        </AttrItem>
        <AttrItem label="Crate" mono>
          {req.crate ?? "—"}
        </AttrItem>
        <AttrItem label="Action" mono>
          {req.action ?? "attestation"}
        </AttrItem>
        <AttrItem label="Target" mono>
          {req.target ?? "—"}
        </AttrItem>
        <AttrItem label="Worker / Slot">
          {req.slot === undefined
            ? entry.hostLabel
            : `${entry.hostLabel} · slot ${String(req.slot)}`}
        </AttrItem>
        <AttrItem label="CPU">{pct(req.cpuPct)}</AttrItem>
        <AttrItem label="Started">
          <TimestampStack unixMs={entry.startedAtMs} />
        </AttrItem>
        <AttrItem label="Elapsed">{withRatio(entry.elapsedMs, props.baselineMs)}</AttrItem>
        <AttrItem label="Session" mono title={req.session} className={ATTR_SPAN_2}>
          {req.session ?? "—"}
        </AttrItem>
        <AttrItem label="Command" className="col-span-full">
          <code className="block rounded border border-line bg-page px-2 py-[5px] font-mono text-[11.5px] wrap-break-word whitespace-pre-wrap">
            {req.command}
          </code>
        </AttrItem>
      </dl>
      <ActiveStepper entry={entry} />
      <OutputViewer
        lines={req.outputTail ?? []}
        totalLines={req.outputLinesTotal}
        truncated={req.outputTruncated}
        stderrOnly={props.stderrOnly}
        onStderrOnly={props.onStderrOnly}
        emptyReason="Live stdout/stderr snapshot not yet available for this process."
      />
    </div>
  );
}

/** Each stage's time and share of a completed run. */
function CompletedStepper({ row }: { readonly row: MergedCompletedRow }): ReactElement {
  const { totalMs } = computeRowStages(row);
  const steps = [
    ["Lock", row.lockMs, "lock"],
    ["Prepare", row.preparationMs, "prepare"],
    ["Execute", row.commandMs, "command"],
    ["Postprocess", row.postprocessingMs, "post"],
    ["Publish", row.publicationMs, "publish"],
  ] as const;
  return (
    <ol className={STEPPER} data-attest="stepper" aria-label="Completed pipeline stage breakdown">
      {steps.map(([label, ms, stage]) => {
        const share = ms !== undefined && totalMs > 0 ? Math.round((ms / totalMs) * 100) : 0;
        return (
          <li key={label} className={cn(STEP, STEP_STATE[ms === undefined ? "pending" : "done"])}>
            <span className={`${SWATCH} ${STAGE_FILL[stage]}`} />
            <span>{label}</span>
            <span className={STEP_TIME}>
              {ms === undefined ? "—" : `${latency(ms)} (${String(share)}%)`}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function CompletedInspector(
  props: InspectorOutputProps & {
    readonly row: MergedCompletedRow;
    readonly baselineMs: number | null;
  },
): ReactElement {
  const { row } = props;
  return (
    <div className={INSPECTOR} data-attest="inspector">
      <dl className={ATTR_GRID}>
        <AttrItem label="Repository">{row.repo ?? "—"}</AttrItem>
        <AttrItem label="Branch">{row.branch ?? "—"}</AttrItem>
        <AttrItem label="Commit" mono title={row.commit ?? undefined}>
          {row.commit === null ? "—" : shortSha(row.commit)}
        </AttrItem>
        <AttrItem label="Crate" mono>
          {row.crate ?? "—"}
        </AttrItem>
        <AttrItem label="Action" mono>
          {row.action}
        </AttrItem>
        <AttrItem label="Target" mono>
          {row.target ?? "—"}
        </AttrItem>
        <AttrItem label="Worker / Slot">
          {row.slot === null ? row.worker : `${row.worker} · slot ${String(row.slot)}`}
        </AttrItem>
        <AttrItem label="Outcome">{outcomeLabel(row)}</AttrItem>
        <AttrItem label="Started">
          <TimestampStack unixMs={row.startedAtMs} />
        </AttrItem>
        <AttrItem label="Ended">
          <TimestampStack unixMs={row.finishedAtMs} />
        </AttrItem>
        <AttrItem label="Duration">{withRatio(row.workerMs, props.baselineMs)}</AttrItem>
        <AttrItem label="Session" mono title={row.session} className={ATTR_SPAN_2}>
          {row.session}
        </AttrItem>
      </dl>
      <CompletedStepper row={row} />
      <OutputViewer
        lines={row.outputTail}
        totalLines={row.outputLinesTotal}
        truncated={row.outputTruncated}
        stderrOnly={props.stderrOnly}
        onStderrOnly={props.onStderrOnly}
        emptyReason="No stdout/stderr ring-buffer snapshot retained for this historical Signal row (worker retains the latest completed tails in memory)."
      />
    </div>
  );
}
