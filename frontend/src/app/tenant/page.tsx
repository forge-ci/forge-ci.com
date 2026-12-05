// The tenant console (`/tenant`): an organization's repositories, cache scopes and usage.
import { Fragment, StrictMode, useRef, useState, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useStore } from "zustand";

import { href } from "../../run-views/views";
import {
  createTenantStore,
  REFRESH_KEY,
  repositoryKey,
  scopeKey,
  type Repository,
  type Scope,
  type Snapshot,
  type TenantState,
  type TenantStore,
} from "./store";

function RepositoryCard(props: {
  readonly org: string;
  readonly repo: Repository;
  /** `null` for a member, who cannot change a repository. */
  readonly onToggle: ((enabled: boolean) => void) | null;
  readonly pending: boolean;
}): ReactElement {
  const { repo, onToggle } = props;
  const job =
    repo.latest_run_id !== null && repo.latest_job_id !== null
      ? { run: repo.latest_run_id, id: repo.latest_job_id }
      : null;
  return (
    <article>
      <h3>{repo.name}</h3>
      <p>{repo.enabled ? "Enabled" : "Disabled"}</p>
      {repo.labels.length > 0 && <code>{`runs-on: ${JSON.stringify(repo.labels)}`}</code>}
      {job !== null && (
        <>
          {" "}
          <a href={href([props.org, repo.name, String(job.run), String(job.id)])}>
            {`Job ${String(job.id)}`}
          </a>
        </>
      )}
      {onToggle !== null && (
        <>
          {" "}
          <button
            type="button"
            disabled={props.pending}
            onClick={() => {
              onToggle(!repo.enabled);
            }}
          >
            {`${repo.enabled ? "Disable" : "Enable"} ${repo.name}`}
          </button>
        </>
      )}
    </article>
  );
}

function Repositories({
  state,
}: {
  readonly state: TenantState & { snapshot: Snapshot };
}): ReactElement {
  const { snapshot, org, pending } = state;
  const canInstall =
    snapshot.owner && snapshot.install_available && snapshot.installation_id === null;
  return (
    <section id="repositories">
      <h2>Repositories</h2>
      <button type="button" disabled={pending.has(REFRESH_KEY)} onClick={state.refresh}>
        Refresh repositories
      </button>
      {canInstall && (
        <a href={`/api/tenant/${encodeURIComponent(org)}/install`}>Install GitHub App</a>
      )}
      {snapshot.repositories.length === 0 && <p>No installed repositories.</p>}
      {snapshot.repositories.map((repo) => (
        <RepositoryCard
          key={repo.name}
          org={org}
          repo={repo}
          pending={pending.has(repositoryKey(repo.name))}
          onToggle={
            snapshot.owner
              ? (enabled): void => {
                  state.setRepositoryEnabled(repo.name, enabled);
                }
              : null
          }
        />
      ))}
    </section>
  );
}

/** Asks the owner to type the scope's id before the reset can be sent. */
function ResetScope(props: {
  readonly scope: Scope;
  readonly pending: boolean;
  readonly onReset: (confirmation: string) => void;
}): ReactElement {
  const { scope } = props;
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const opener = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // The panel and the button replace each other, so the next one is rendered before it is focused.
  const toggle = (next: boolean): void => {
    flushSync(() => {
      setOpen(next);
      setTyped("");
    });
    (next ? input : opener).current?.focus();
  };
  if (!open) {
    return (
      <button
        ref={opener}
        type="button"
        onClick={() => {
          toggle(true);
        }}
      >
        {`Reset ${scope.id}`}
      </button>
    );
  }
  return (
    <div>
      <p>This clears all seeds and cached data in this scope.</p>
      <label>
        {`Type ${scope.id} to confirm`}
        <input
          ref={input}
          value={typed}
          onChange={(event) => {
            setTyped(event.currentTarget.value);
          }}
        />
      </label>
      <button
        type="button"
        disabled={typed !== scope.id || props.pending}
        onClick={() => {
          props.onReset(typed);
        }}
      >
        Confirm reset
      </button>
      <button
        type="button"
        onClick={() => {
          toggle(false);
        }}
      >
        Cancel
      </button>
    </div>
  );
}

function Scopes({ state }: { readonly state: TenantState & { snapshot: Snapshot } }): ReactElement {
  const { snapshot } = state;
  return (
    <section id="scopes">
      <h2>Cache scopes</h2>
      {snapshot.scopes.length === 0 && <p>No cache scopes.</p>}
      {snapshot.scopes.map((scope) => (
        <article key={scope.id}>
          <h3>{scope.id}</h3>
          <p>{`${String(scope.bytes)} / ${String(scope.quota_bytes)} bytes`}</p>
          <p>{scope.repositories.join(", ") || "No repositories"}</p>
          {snapshot.owner && (
            // A fresh snapshot closes an open confirmation, as a reset has then gone through.
            <ResetScope
              key={state.revision}
              scope={scope}
              pending={state.pending.has(scopeKey(scope.id))}
              onReset={(confirmation) => {
                state.resetScope(scope.id, confirmation);
              }}
            />
          )}
        </article>
      ))}
    </section>
  );
}

function Usage({ snapshot }: { readonly snapshot: Snapshot }): ReactElement {
  return (
    <section id="usage">
      <h2>Usage</h2>
      <p>{snapshot.period}</p>
      <table>
        <thead>
          <tr>
            <th>Repository</th>
            <th>Minutes</th>
            <th>Cache bytes</th>
          </tr>
        </thead>
        <tbody>
          {snapshot.repositories.map((repo) => (
            <tr key={repo.name}>
              <td>{repo.name}</td>
              <td>{repo.minutes}</td>
              <td>{repo.cache_bytes}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function TenantPage({ store }: { readonly store: TenantStore }): ReactElement {
  const state = useStore(store);
  const { snapshot } = state;
  return (
    <>
      <h1>Tenant console</h1>
      <nav id="organizations" aria-label="Organizations">
        {state.orgs.map((name) => (
          <Fragment key={name}>
            <a href={`/tenant?org=${encodeURIComponent(name)}`}>{name}</a>{" "}
          </Fragment>
        ))}
      </nav>
      <nav aria-label="Tenant console">
        <a href="#repositories">Repositories</a> <a href="#scopes">Cache scopes</a>{" "}
        <a href="#usage">Usage</a>
      </nav>
      <p id="status" role="status">
        {state.status}
      </p>
      <div id="console">
        {snapshot !== null && (
          <>
            <Repositories state={{ ...state, snapshot }} />
            <Scopes state={{ ...state, snapshot }} />
            <Usage snapshot={snapshot} />
          </>
        )}
      </div>
    </>
  );
}

/** Render the console into `main` and load it. */
export function startTenant(main: HTMLElement): TenantStore {
  const store = createTenantStore();
  createRoot(main).render(
    <StrictMode>
      <TenantPage store={store} />
    </StrictMode>,
  );
  void store.getState().start();
  return store;
}
