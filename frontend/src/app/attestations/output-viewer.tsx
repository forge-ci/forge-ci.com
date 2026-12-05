// Captured stdout and stderr of one attestation, with a stderr-only filter and Copy.
import { useState, type ReactElement } from "react";

import type { AttestationOutputLine } from "../../api";
import { formatOffset } from "../../attestation-model";
import { cn } from "../cn";
import { MINI_BUTTON } from "./styles";

export interface OutputViewerProps {
  readonly lines: readonly AttestationOutputLine[];
  readonly totalLines: number | undefined;
  readonly truncated: boolean | undefined;
  readonly stderrOnly: boolean;
  readonly onStderrOnly: (stderrOnly: boolean) => void;
  /** Why there is nothing to show. */
  readonly emptyReason: string;
}

function summary(props: OutputViewerProps, stderrCount: number): string {
  const { lines, totalLines } = props;
  if (lines.length === 0) return "No output captured";
  if (props.truncated === true && totalLines !== undefined && totalLines > lines.length) {
    return `Showing latest ${String(lines.length)} of ${String(totalLines)} lines (scrubbed)`;
  }
  return `${String(lines.length)} lines captured · ${String(stderrCount)} stderr (scrubbed)`;
}

function CopyButton({ lines }: { readonly lines: readonly AttestationOutputLine[] }): ReactElement {
  const [label, setLabel] = useState("Copy");
  return (
    <button
      type="button"
      className={MINI_BUTTON}
      onClick={() => {
        if (!("clipboard" in navigator)) return;
        const payload = lines.map((line) => `[${line.stream}] ${line.text}`).join("\n");
        void navigator.clipboard.writeText(payload).then(
          () => {
            setLabel("Copied");
          },
          () => {
            setLabel("Copy failed");
          },
        );
      }}
    >
      {label}
    </button>
  );
}

export function OutputViewer(props: OutputViewerProps): ReactElement {
  const { lines, stderrOnly } = props;
  const stderr = lines.filter((line) => line.stream === "stderr");
  const shown = stderrOnly ? stderr : lines;
  return (
    <div className="overflow-hidden rounded-md border border-line bg-surface" data-attest="output">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-2.5 py-1.5 text-[12px] text-ink-secondary">
        <span>{summary(props, stderr.length)}</span>
        <div className="inline-flex items-center gap-1.5">
          {lines.length > 0 && (
            <>
              <button
                type="button"
                className={MINI_BUTTON}
                aria-pressed={!stderrOnly}
                onClick={() => {
                  props.onStderrOnly(false);
                }}
              >
                {`All (${String(lines.length)})`}
              </button>
              <button
                type="button"
                className={MINI_BUTTON}
                aria-pressed={stderrOnly}
                disabled={stderr.length === 0}
                onClick={() => {
                  props.onStderrOnly(true);
                }}
              >
                {`stderr (${String(stderr.length)})`}
              </button>
              <CopyButton lines={shown} />
            </>
          )}
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="m-0 px-2.5 py-3 text-[12px] text-ink-muted">{props.emptyReason}</p>
      ) : (
        <div
          className="max-h-[260px] overflow-auto bg-term px-2.5 py-2 font-code text-[12px] leading-[1.48] text-term-ink"
          role="log"
        >
          {shown.map((line, index) => (
            // Lines are an append-only tail; their position identifies them.
            <div
              key={index}
              className={cn(
                "grid grid-cols-[44px_54px_minmax(0,1fr)] gap-2 rounded-[3px] px-1 py-[1.5px]",
                line.stream === "stderr" && "bg-term-danger",
              )}
              data-stream={line.stream}
            >
              <span
                className={cn(
                  "text-[10px] font-bold uppercase",
                  line.stream === "stderr" ? "text-term-danger-ink" : "text-term-muted",
                )}
              >
                {line.stream === "stderr" ? "stderr" : "stdout"}
              </span>
              <span className="text-right text-term-muted tabular-nums">
                {formatOffset(line.tMs)}
              </span>
              <span className="wrap-anywhere whitespace-pre-wrap">{line.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
