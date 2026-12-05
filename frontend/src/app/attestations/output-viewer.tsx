// Captured stdout and stderr of one attestation, with a stderr-only filter and Copy.
import { useState, type ReactElement } from "react";

import type { AttestationOutputLine } from "../../api";
import { formatOffset } from "../../attestation-model";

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
      className="attest-mini-btn"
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
    <div className="attest-output-panel">
      <div className="attest-output-header">
        <span className="attest-output-meta">{summary(props, stderr.length)}</span>
        <div className="attest-output-actions">
          {lines.length > 0 && (
            <>
              <button
                type="button"
                className="attest-mini-btn"
                aria-pressed={!stderrOnly}
                onClick={() => {
                  props.onStderrOnly(false);
                }}
              >
                {`All (${String(lines.length)})`}
              </button>
              <button
                type="button"
                className="attest-mini-btn"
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
        <p className="attest-output-empty">{props.emptyReason}</p>
      ) : (
        <div className="attest-output-lines" role="log">
          {shown.map((line, index) => (
            // Lines are an append-only tail; their position identifies them.
            <div key={index} className={`attest-output-line attest-stream-${line.stream}`}>
              <span className={`attest-stream-tag attest-stream-tag-${line.stream}`}>
                {line.stream === "stderr" ? "stderr" : "stdout"}
              </span>
              <span className="attest-line-time">{formatOffset(line.tMs)}</span>
              <span className="attest-line-text">{line.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
