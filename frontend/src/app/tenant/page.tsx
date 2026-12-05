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
import { A, Button, H1, H2, H3, Input, Label, P, Table, Td, Th } from "../ui/document";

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
      <H3>{repo.name}</H3>
      <P>{repo.enabled ? "Enabled" : "Disabled"}</P>
      {repo.labels.length > 0 && <code>{`runs-on: ${JSON.stringify(repo.labels)}`}</code>}
      {job !== null && (
        <>
          {" "}
          <A href={href([props.org, repo.name, String(job.run), String(job.id)])}>
            {`Job ${String(job.id)}`}
          </A>
        </>
      )}
      {onToggle !== null && (
        <>
          {" "}
          <Button
            type="button"
            disabled={props.pending}
            onClick={() => {
              onToggle(!repo.enabled);
            }}
          >
            {`${repo.enabled ? "Disable" : "Enable"} ${repo.name}`}
          </Button>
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
      <H2>Repositories</H2>
      <Button type="button" disabled={pending.has(REFRESH_KEY)} onClick={state.refresh}>
        Refresh repositories
      </Button>
      {canInstall && (
        <A href={`/api/tenant/${encodeURIComponent(org)}/install`}>Install GitHub App</A>
      )}
      {snapshot.repositories.length === 0 && <P>No installed repositories.</P>}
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
      <Button
        ref={opener}
        type="button"
        onClick={() => {
          toggle(true);
        }}
      >
        {`Reset ${scope.id}`}
      </Button>
    );
  }
  return (
    <div>
      <P>This clears all seeds and cached data in this scope.</P>
      <Label>
        {`Type ${scope.id} to confirm`}
        <Input
          ref={input}
          value={typed}
          onChange={(event) => {
            setTyped(event.currentTarget.value);
          }}
        />
      </Label>
      <Button
        type="button"
        disabled={typed !== scope.id || props.pending}
        onClick={() => {
          props.onReset(typed);
        }}
      >
        Confirm reset
      </Button>
      <Button
        type="button"
        onClick={() => {
          toggle(false);
        }}
      >
        Cancel
      </Button>
    </div>
  );
}

function Scopes({ state }: { readonly state: TenantState & { snapshot: Snapshot } }): ReactElement {
  const { snapshot } = state;
  return (
    <section id="scopes">
      <H2>Cache scopes</H2>
      {snapshot.scopes.length === 0 && <P>No cache scopes.</P>}
      {snapshot.scopes.map((scope) => (
        <article key={scope.id}>
          <H3>{scope.id}</H3>
          <P>{`${String(scope.bytes)} / ${String(scope.quota_bytes)} bytes`}</P>
          <P>{scope.repositories.join(", ") || "No repositories"}</P>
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
      <H2>Usage</H2>
      <P>{snapshot.period}</P>
      <Table>
        <thead>
          <tr>
            <Th>Repository</Th>
            <Th>Minutes</Th>
            <Th>Cache bytes</Th>
          </tr>
        </thead>
        <tbody>
          {snapshot.repositories.map((repo) => (
            <tr key={repo.name}>
              <Td>{repo.name}</Td>
              <Td>{repo.minutes}</Td>
              <Td>{repo.cache_bytes}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

export function TenantPage({ store }: { readonly store: TenantStore }): ReactElement {
  const state = useStore(store);
  const { snapshot } = state;
  return (
    <>
      <H1>Tenant console</H1>
      <nav id="organizations" aria-label="Organizations">
        {state.orgs.map((name) => (
          <Fragment key={name}>
            <A href={`/tenant?org=${encodeURIComponent(name)}`}>{name}</A>{" "}
          </Fragment>
        ))}
      </nav>
      <nav aria-label="Tenant console">
        <A href="#repositories">Repositories</A> <A href="#scopes">Cache scopes</A>{" "}
        <A href="#usage">Usage</A>
      </nav>
      <P id="status" role="status">
        {state.status}
      </P>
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
