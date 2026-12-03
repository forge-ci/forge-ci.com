import * as v from "valibot";

import "./run-views/style.css";
import { readResponseJsonValidated } from "./api-validate";
import { fetchWithTimeout } from "./async-runtime";
import { element, href, link } from "./run-views/views";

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

type Scope = v.InferOutput<typeof ScopeSchema>;
type Snapshot = v.InferOutput<typeof SnapshotSchema>;

function container(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing tenant console element ${id}`);
  return node;
}

const root = container("console");
const status = container("status");
const organizations = container("organizations");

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

function section(id: string, title: string): HTMLElement {
  const node = element("section");
  node.id = id;
  node.append(element("h2", title));
  return node;
}

function button(label: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  return node;
}

function action(control: HTMLButtonElement, task: () => Promise<void>): void {
  control.disabled = true;
  status.textContent = "";
  void task().catch((error: unknown) => {
    status.textContent = error instanceof Error ? error.message : "Tenant request failed.";
    control.disabled = false;
  });
}

function scopeCard(
  scope: Scope,
  reset: (confirmation: string) => Promise<void>,
  owner: boolean,
): HTMLElement {
  const card = element("article");
  card.append(
    element("h3", scope.id),
    element("p", `${String(scope.bytes)} / ${String(scope.quota_bytes)} bytes`),
    element("p", scope.repositories.join(", ") || "No repositories"),
  );
  if (!owner) return card;
  const open = button(`Reset ${scope.id}`);
  open.addEventListener("click", () => {
    const panel = element("div");
    const label = element("label", `Type ${scope.id} to confirm`);
    const input = document.createElement("input");
    label.append(input);
    const confirm = button("Confirm reset");
    const cancel = button("Cancel");
    confirm.disabled = true;
    input.addEventListener("input", () => {
      confirm.disabled = input.value !== scope.id;
    });
    confirm.addEventListener("click", () => {
      action(confirm, () => reset(input.value));
    });
    cancel.addEventListener("click", () => {
      panel.replaceWith(open);
      open.focus();
    });
    panel.append(
      element("p", "This clears all seeds and cached data in this scope."),
      label,
      confirm,
      cancel,
    );
    open.replaceWith(panel);
    input.focus();
  });
  card.append(open);
  return card;
}

function usage(snapshot: Snapshot): HTMLElement {
  const node = section("usage", "Usage");
  node.append(element("p", snapshot.period));
  const table = document.createElement("table");
  const header = table.createTHead().insertRow();
  for (const value of ["Repository", "Minutes", "Cache bytes"]) header.append(element("th", value));
  const rows = table.createTBody();
  for (const repo of snapshot.repositories) {
    const row = rows.insertRow();
    for (const value of [repo.name, repo.minutes, repo.cache_bytes])
      row.insertCell().textContent = String(value);
  }
  node.append(table);
  return node;
}

type Repository = v.InferOutput<typeof RepositorySchema>;

function renderRepoCard(
  org: string,
  api: string,
  repo: Repository,
  onToggle: (repoName: string, nextEnabled: boolean, btn: HTMLButtonElement) => void,
): HTMLElement {
  const card = element("article");
  card.append(element("h3", repo.name));
  card.append(element("p", repo.enabled ? "Enabled" : "Disabled"));
  if (repo.labels.length) card.append(element("code", `runs-on: ${JSON.stringify(repo.labels)}`));
  if (repo.latest_run_id !== null && repo.latest_job_id !== null) {
    card.append(
      " ",
      link(
        `Job ${String(repo.latest_job_id)}`,
        href([org, repo.name, String(repo.latest_run_id), String(repo.latest_job_id)]),
      ),
    );
  }
  if (api !== "") {
    const toggle = button(`${repo.enabled ? "Disable" : "Enable"} ${repo.name}`);
    toggle.addEventListener("click", () => {
      onToggle(repo.name, !repo.enabled, toggle);
    });
    card.append(" ", toggle);
  }
  return card;
}

async function main(): Promise<void> {
  const orgs = await readResponseJsonValidated(
    await request("/api/tenant/orgs"),
    OrgsResponseSchema,
    "/api/tenant/orgs",
  );
  const org = new URLSearchParams(location.search).get("org") ?? orgs[0] ?? "";
  if (!orgs.includes(org)) throw new Error("Organization access denied.");
  for (const name of orgs)
    organizations.append(link(name, `/tenant?org=${encodeURIComponent(name)}`), " ");
  const api = `/api/tenant/${encodeURIComponent(org)}`;

  async function refresh(): Promise<void> {
    const snapshot = await readResponseJsonValidated(
      await request(`${api}/console`),
      SnapshotSchema,
      `${api}/console`,
    );
    const repos = section("repositories", "Repositories");
    const reload = button("Refresh repositories");
    reload.addEventListener("click", () => {
      action(reload, refresh);
    });
    repos.append(reload);
    if (snapshot.owner && snapshot.install_available && snapshot.installation_id === null) {
      repos.append(link("Install GitHub App", `${api}/install`));
    }
    if (snapshot.repositories.length === 0)
      repos.append(element("p", "No installed repositories."));
    for (const repo of snapshot.repositories) {
      repos.append(
        renderRepoCard(org, snapshot.owner ? api : "", repo, (repoName, nextEnabled, toggle) => {
          action(toggle, async () => {
            await request(`${api}/repos/${encodeURIComponent(repoName)}`, { enabled: nextEnabled });
            await refresh();
          });
        }),
      );
    }
    const scopes = section("scopes", "Cache scopes");
    if (!snapshot.scopes.length) scopes.append(element("p", "No cache scopes."));
    for (const scope of snapshot.scopes) {
      scopes.append(
        scopeCard(
          scope,
          async (confirmation) => {
            const response = await request(`${api}/scopes/${encodeURIComponent(scope.id)}/reset`, {
              confirmation,
            });
            const audit = await readResponseJsonValidated(
              response,
              AuditResponseSchema,
              `${api}/scopes/reset`,
            );
            status.textContent = `Scope ${scope.id} reset. Audit entry ${audit.id}.`;
            await refresh();
          },
          snapshot.owner,
        ),
      );
    }
    root.replaceChildren(repos, scopes, usage(snapshot));
  }

  await refresh();
}

void main().catch((error: unknown) => {
  status.textContent = error instanceof Error ? error.message : "Tenant console unavailable.";
});
