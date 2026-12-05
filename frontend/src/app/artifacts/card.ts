// The Artifact Cache card and its summary strip, as two islands.
//
// The dashboard places `element` under Git Ops > Jobs and `summaryElement` on
// the Utilization tab. Both hide themselves while the relay is not configured.
import { fetchArtifactCacheStatus, type ArtifactCacheStatus } from "../../artifacts";
import { SingleFlightTask } from "../../async-runtime";
import { mountIsland } from "../island";
import { CARD, CARD_BASE } from "../ui/dashboard";
import { ArtifactCacheContent, ArtifactCacheSummary } from "./artifact-cache";

export interface ArtifactCacheCardOptions {
  /** Called when the user asks for the full card from the summary strip. */
  readonly onOpenFull?: () => void;
}

function section(className: string, label: string): HTMLElement {
  const element = document.createElement("section");
  element.className = className;
  element.dataset["ui"] = "card";
  element.setAttribute("aria-label", label);
  element.hidden = true;
  return element;
}

export class ArtifactCacheCard {
  readonly element = section(`${CARD} mt-5`, "Artifact Cache");
  readonly summaryElement = section(
    `${CARD_BASE} mt-4 border-line px-4 py-3`,
    "Artifact Cache summary",
  );
  private readonly content = mountIsland(this.element, ArtifactCacheContent);
  private readonly summary = mountIsland(this.summaryElement, ArtifactCacheSummary);
  private readonly onOpenFull: (() => void) | undefined;
  private readonly refreshTask = new SingleFlightTask();
  private latest: ArtifactCacheStatus | null = null;

  constructor(options?: ArtifactCacheCardOptions) {
    this.onOpenFull = options?.onOpenFull;
    this.element.id = "gitops-artifact-cache";
    this.summaryElement.id = "artifact-cache-summary";
  }

  private setHidden(hidden: boolean): void {
    this.element.hidden = hidden;
    this.summaryElement.hidden = hidden;
  }

  update(status: ArtifactCacheStatus | null): void {
    this.latest = status;
    if (status?.configured !== true) {
      this.setHidden(true);
      return;
    }
    this.setHidden(false);
    this.content.render({ status });
    this.summary.render({ status, onOpenFull: this.onOpenFull });
  }

  async refresh(timeoutMs?: number): Promise<void> {
    await this.refreshTask.run(async (signal) => {
      try {
        const next = await fetchArtifactCacheStatus(signal, timeoutMs);
        if (!signal.aborted) this.update(next);
      } catch {
        // A failed refresh keeps what is shown. Nothing was ever shown: stay hidden.
        if (!signal.aborted && this.latest === null) this.setHidden(true);
      }
    }, "drop-if-running");
  }

  dispose(): void {
    this.refreshTask.dispose();
    this.content.unmount();
    this.summary.unmount();
  }
}
