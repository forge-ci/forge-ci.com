// "Artifact Cache Janitor": the cache's status, a dry-run sweep and a confirmed live sweep.
import { useRef, type ReactElement } from "react";
import { flushSync } from "react-dom";
import * as v from "valibot";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import {
  computeR2Budget,
  computeSpoolUsage,
  fetchArtifactCacheStatus,
  parseJanitorSweepResult,
  type JanitorSweepResult,
} from "../../artifacts";
import { errorLines, errorMessage, operatorApi } from "./api";
import { ErrorList } from "./error-list";

export interface JanitorState {
  readonly status: string;
  /** The cache is configured and not online. */
  readonly degraded: boolean;
  readonly sweeping: boolean;
  /** The live sweep is waiting to be confirmed. */
  readonly confirming: boolean;
  readonly errors: readonly string[];
  /** The last sweep's counts, or a progress message while one runs. */
  readonly result: JanitorSweepResult | string;
  readonly loadStatus: () => Promise<void>;
  readonly setConfirming: (confirming: boolean) => void;
  readonly sweep: (dryRun: boolean) => Promise<void>;
}

export type JanitorStore = StoreApi<JanitorState>;

async function readStatus(): Promise<Pick<JanitorState, "status" | "degraded">> {
  const status = await fetchArtifactCacheStatus();
  if (status === null) return { status: "Artifact cache status unavailable.", degraded: false };
  if (!status.configured) {
    return {
      status: "Artifact cache relay is not configured on this instance.",
      degraded: false,
    };
  }
  const parts = [
    `Status: ${status.status}`,
    `Spool: ${computeSpoolUsage(status).valueText}`,
    `R2: ${computeR2Budget(status).valueText}`,
  ];
  if (status.error !== null) parts.push(status.error);
  return { status: parts.join(" · "), degraded: status.status !== "online" };
}

export function createJanitorStore(): JanitorStore {
  return createStore<JanitorState>()((set, get) => ({
    status: "Loading artifact cache status…",
    degraded: false,
    sweeping: false,
    confirming: false,
    errors: [],
    result: "",
    loadStatus: async (): Promise<void> => {
      try {
        set(await readStatus());
      } catch (error) {
        set({ status: errorMessage(error) });
      }
    },
    setConfirming: (confirming): void => {
      set({ confirming });
    },
    sweep: async (dryRun): Promise<void> => {
      set({
        sweeping: true,
        confirming: false,
        errors: [],
        result: dryRun ? "Running dry-run sweep…" : "Running live janitor sweep…",
      });
      try {
        const raw = await operatorApi("artifacts/janitor", v.unknown(), { dry_run: dryRun });
        const result = parseJanitorSweepResult(raw);
        if (result === null) throw new Error("Unexpected janitor sweep response.");
        set({ result });
        await get().loadStatus();
      } catch (error) {
        set({ result: "", errors: errorLines(error) });
      } finally {
        set({ sweeping: false });
      }
    },
  }));
}

function SweepResult({ result }: { readonly result: JanitorSweepResult }): ReactElement {
  const counts = [
    ["r2_objects_scanned", String(result.r2ObjectsScanned)],
    ["r2_expired_deleted", String(result.r2ExpiredDeleted)],
    ["r2_budget_evicted", String(result.r2BudgetEvicted)],
    ["spools_unlinked", String(result.spoolsUnlinked)],
    ["warnings", result.warnings.length > 0 ? result.warnings.join("; ") : "None"],
  ] as const;
  return (
    <>
      <p>
        {result.dryRun
          ? "Dry-run sweep completed (no objects deleted)."
          : "Live janitor sweep completed."}
      </p>
      <dl className="janitor-counts">
        {counts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function JanitorSection({ store }: { readonly store: JanitorStore }): ReactElement {
  const state = useStore(store);
  const run = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  // The confirmation is in the page, hidden, so it has to be shown before focus can move to it.
  const setConfirming = (confirming: boolean): void => {
    flushSync(() => {
      state.setConfirming(confirming);
    });
    (confirming ? confirm : run).current?.focus();
  };
  return (
    <section aria-labelledby="artifact-janitor-heading" className="janitor-card">
      <h2 id="artifact-janitor-heading">Artifact Cache Janitor</h2>
      <p id="artifact-cache-state" role="status" className={state.degraded ? "drift" : undefined}>
        {state.status}
      </p>
      <div className="janitor-actions">
        <button
          id="janitor-dry-run"
          type="button"
          disabled={state.sweeping}
          onClick={() => {
            void state.sweep(true);
          }}
        >
          Dry-Run Sweep
        </button>
        <button
          ref={run}
          id="janitor-run"
          type="button"
          disabled={state.sweeping}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Run Sweep
        </button>
      </div>
      <div id="janitor-confirm-box" className="janitor-confirm" hidden={!state.confirming}>
        <p>
          Confirm live janitor sweep: expired and over-budget R2 objects will be deleted and stale
          spools unlinked.
        </p>
        <div className="janitor-actions">
          <button
            ref={confirm}
            id="janitor-confirm-run"
            type="button"
            disabled={state.sweeping}
            onClick={() => {
              void state.sweep(false);
            }}
          >
            Confirm live sweep
          </button>
          <button
            id="janitor-confirm-cancel"
            type="button"
            onClick={() => {
              setConfirming(false);
            }}
          >
            Cancel
          </button>
        </div>
      </div>
      <ErrorList id="janitor-errors" errors={state.errors} />
      <div id="janitor-result" role="status">
        {typeof state.result === "string" ? state.result : <SweepResult result={state.result} />}
      </div>
    </section>
  );
}
