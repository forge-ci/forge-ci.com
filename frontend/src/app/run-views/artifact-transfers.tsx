// Artifact transfers of a run or job, one chip per transfer.
import type { ReactElement } from "react";

import {
  artifactChip,
  artifactTransferKey,
  type ArtifactTransfer,
} from "../../run-views/artifact-transfers";
import { type Island, mountIsland } from "../island";

export interface ArtifactTransferChipsProps {
  readonly transfers: readonly ArtifactTransfer[];
}

/** The "Artifacts" label and its chips; nothing when there are no transfers. */
export function ArtifactTransferChips({ transfers }: ArtifactTransferChipsProps): ReactElement {
  if (transfers.length === 0) return <></>;
  return (
    <>
      <span className="artifact-transfers-label">Artifacts</span>
      {transfers.map((transfer, index) => {
        const chip = artifactChip(transfer);
        return (
          // Identical transfers can repeat in a snapshot, so the position is part of the key.
          <span
            key={`${artifactTransferKey(transfer)}#${String(index)}`}
            className={chip.className}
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
    <div className="artifact-transfers" aria-label="Artifact transfers">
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
