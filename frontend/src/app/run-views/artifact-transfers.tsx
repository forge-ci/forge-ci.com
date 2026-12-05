// Artifact transfers of a run or job, one chip per transfer.
import type { ReactElement } from "react";

import {
  artifactChip,
  artifactTransferKey,
  type ArtifactTransfer,
  type ChipTone,
} from "../../run-views/artifact-transfers";
import { cn } from "../cn";
import { type Island, mountIsland } from "../island";

/** Layout of a strip of chips. */
export const TRANSFER_STRIP = "my-3 flex flex-wrap items-center gap-[0.45rem]";

const CHIP =
  "inline-flex items-center rounded-full border px-[0.6rem] py-[0.2rem] text-[0.82rem] tabular-nums";

// Fill, then border and text. A checksum mismatch replaces the border and the text.
const TONES: Record<ChipTone, readonly [fill: string, ink: string]> = {
  plain: ["bg-slate-surface", "border-slate-border text-slate-ink"],
  lan: ["bg-slate-ok-bg", "border-slate-ok text-slate-ok-ink"],
  peer: ["bg-slate-cyan-bg", "border-slate-cyan text-slate-cyan-ink"],
  "direct-r2": ["bg-slate-violet-bg", "border-slate-violet text-slate-violet-ink"],
  stream: ["bg-slate-surface", "border-slate-teal text-slate-ink"],
  r2: ["bg-slate-surface", "border-slate-accent text-slate-ink"],
  fallback: ["bg-slate-surface", "border-slate-warn text-slate-warn-ink"],
};
const WARN = "border-slate-warn text-slate-warn-ink";

export interface ArtifactTransferChipsProps {
  readonly transfers: readonly ArtifactTransfer[];
}

/** The "Artifacts" label and its chips; nothing when there are no transfers. */
export function ArtifactTransferChips({ transfers }: ArtifactTransferChipsProps): ReactElement {
  if (transfers.length === 0) return <></>;
  return (
    <>
      <span className="text-[0.85rem] font-semibold text-slate-muted">Artifacts</span>
      {transfers.map((transfer, index) => {
        const chip = artifactChip(transfer);
        const [fill, ink] = TONES[chip.tone];
        return (
          // Identical transfers can repeat in a snapshot, so the position is part of the key.
          <span
            key={`${artifactTransferKey(transfer)}#${String(index)}`}
            className={cn(CHIP, fill, chip.warn ? WARN : ink)}
            data-chip={chip.tone}
            data-warn={chip.warn ? "" : undefined}
            title={chip.title}
          >
            {chip.text}
          </span>
        );
      })}
    </>
  );
}

/** The strip inside a snapshot view. */
export function ArtifactTransferStrip(props: ArtifactTransferChipsProps): ReactElement | null {
  if (props.transfers.length === 0) return null;
  return (
    <div className={TRANSFER_STRIP} aria-label="Artifact transfers">
      <ArtifactTransferChips {...props} />
    </div>
  );
}

const islands = new WeakMap<HTMLElement, Island<ArtifactTransferChipsProps>>();

/** Fill `container` with chips, and hide it while there are none. */
export function renderArtifactTransfers(
  container: HTMLElement,
  transfers: readonly ArtifactTransfer[],
): void {
  let island = islands.get(container);
  if (island === undefined) {
    island = mountIsland(container, ArtifactTransferChips);
    islands.set(container, island);
  }
  container.hidden = transfers.length === 0;
  island.render({ transfers });
}
