// The tenant console's data: the viewer's organizations, the selected organization's
// repositories, cache scopes and usage, and the actions an owner can take.
import * as v from "valibot";
import { createStore, type StoreApi } from "zustand/vanilla";

import { readResponseJsonValidated } from "../../api-validate";
import { fetchWithTimeout } from "../../async-runtime";

const RepositorySchema = v.object({
  name: v.string(),
  enabled: v.boolean(),
  labels: v.array(v.string()),
  minutes: v.number(),
  cache_bytes: v.number(),
  latest_run_id: v.nullable(v.number()),
  latest_job_id: v.nullable(v.number()),
});

const ScopeSchema = v.object({
  id: v.string(),
  repositories: v.array(v.string()),
  bytes: v.number(),
  quota_bytes: v.number(),
});

const SnapshotSchema = v.object({
  owner: v.boolean(),
  install_available: v.boolean(),
  installation_id: v.nullable(v.number()),
  repositories: v.array(RepositorySchema),
  scopes: v.array(ScopeSchema),
  period: v.string(),
});

const AuditResponseSchema = v.object({ id: v.string() });
const OrgsResponseSchema = v.array(v.string());

export type Repository = v.InferOutput<typeof RepositorySchema>;
export type Scope = v.InferOutput<typeof ScopeSchema>;
export type Snapshot = v.InferOutput<typeof SnapshotSchema>;

export interface TenantState {
  readonly orgs: readonly string[];
  readonly org: string;
  readonly snapshot: Snapshot | null;
  /** Counts the snapshots loaded, so a view can tell a fresh one from the one before. */
  readonly revision: number;
  /** The last action's failure, or what it did. */
  readonly status: string;
  /** Keys of the actions that are running; their controls are disabled. */
  readonly pending: ReadonlySet<string>;
  /** Load the organizations, pick the one in the address, and load its console. */
  readonly start: () => Promise<void>;
  readonly refresh: () => void;
  readonly setRepositoryEnabled: (name: string, enabled: boolean) => void;
  /** Clear a cache scope. `confirmation` is the scope's id as the owner typed it. */
  readonly resetScope: (id: string, confirmation: string) => void;
}

export type TenantStore = StoreApi<TenantState>;

export const REFRESH_KEY = "refresh";

export function repositoryKey(name: string): string {
  return `repo:${name}`;
}

export function scopeKey(id: string): string {
  return `scope:${id}`;
}

async function request(path: string, body?: object): Promise<Response> {
  const response = await fetchWithTimeout(
    path,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  if (!response.ok) {
    const message =
      response.status === 503
        ? "Signal tenant service is unavailable."
        : `Tenant request failed (HTTP ${String(response.status)}).`;
    throw new Error(message);
  }
  return response;
}

export function createTenantStore(): TenantStore {
  return createStore<TenantState>()((set, get) => {
    const api = (): string => `/api/tenant/${encodeURIComponent(get().org)}`;

    async function loadSnapshot(): Promise<void> {
      const path = `${api()}/console`;
      const snapshot = await readResponseJsonValidated(await request(path), SnapshotSchema, path);
      set({ snapshot, revision: get().revision + 1 });
    }

    /** Run `task` with the control behind `key` disabled; a failure becomes the status. */
    function act(key: string, task: () => Promise<void>): void {
      set({ status: "", pending: new Set([...get().pending, key]) });
      void task()
        .catch((error: unknown) => {
          set({ status: error instanceof Error ? error.message : "Tenant request failed." });
        })
        .finally(() => {
          set({ pending: new Set([...get().pending].filter((item) => item !== key)) });
        });
    }

    return {
      orgs: [],
      org: "",
      snapshot: null,
      revision: 0,
      status: "",
      pending: new Set<string>(),
      start: async (): Promise<void> => {
        try {
          const orgs = await readResponseJsonValidated(
            await request("/api/tenant/orgs"),
            OrgsResponseSchema,
            "/api/tenant/orgs",
          );
          const org = new URLSearchParams(location.search).get("org") ?? orgs[0] ?? "";
          if (!orgs.includes(org)) throw new Error("Organization access denied.");
          set({ orgs, org });
          await loadSnapshot();
        } catch (error) {
          set({ status: error instanceof Error ? error.message : "Tenant console unavailable." });
        }
      },
      refresh: (): void => {
        act(REFRESH_KEY, loadSnapshot);
      },
      setRepositoryEnabled: (name, enabled): void => {
        act(repositoryKey(name), async () => {
          await request(`${api()}/repos/${encodeURIComponent(name)}`, { enabled });
          await loadSnapshot();
        });
      },
      resetScope: (id, confirmation): void => {
        act(scopeKey(id), async () => {
          const response = await request(`${api()}/scopes/${encodeURIComponent(id)}/reset`, {
            confirmation,
          });
          const audit = await readResponseJsonValidated(
            response,
            AuditResponseSchema,
            `${api()}/scopes/reset`,
          );
          set({ status: `Scope ${id} reset. Audit entry ${audit.id}.` });
          await loadSnapshot();
        });
      },
    };
  });
}
