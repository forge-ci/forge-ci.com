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
import { AttrItem, TimestampStack } from "./cells";
import { OutputViewer } from "./output-viewer";
import { outcomeLabel } from "./tables-model";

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
    <ol className="attest-stepper" aria-label="Active pipeline stages">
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
          <li key={spec.id} className={`attest-step attest-step-${state}`}>
            <span className="attest-step-name">{spec.label}</span>
            {time !== undefined && <span className="attest-step-time">{time}</span>}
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
    <div className="attest-inspector">
      <dl className="attest-attr-grid">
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
        <AttrItem label="Session" mono title={req.session} className="attest-attr-span2">
          {req.session ?? "—"}
        </AttrItem>
        <AttrItem label="Command" className="attest-attr-full">
          <code className="attest-cmd-bar">{req.command}</code>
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
    ["Lock", row.lockMs, "attest-seg-lock"],
    ["Prepare", row.preparationMs, "attest-seg-prepare"],
    ["Execute", row.commandMs, "attest-seg-command"],
    ["Postprocess", row.postprocessingMs, "attest-seg-post"],
    ["Publish", row.publicationMs, "attest-seg-publish"],
  ] as const;
  return (
    <ol className="attest-stepper" aria-label="Completed pipeline stage breakdown">
      {steps.map(([label, ms, segCls]) => {
        const share = ms !== undefined && totalMs > 0 ? Math.round((ms / totalMs) * 100) : 0;
        return (
          <li
            key={label}
            className={`attest-step ${ms === undefined ? "attest-step-pending" : "attest-step-done"}`}
          >
            <span className={`attest-swatch ${segCls}`} />
            <span className="attest-step-name">{label}</span>
            <span className="attest-step-time">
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
    <div className="attest-inspector">
      <dl className="attest-attr-grid">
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
        <AttrItem label="Session" mono title={row.session} className="attest-attr-span2">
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
