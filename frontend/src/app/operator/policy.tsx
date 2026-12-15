// "Policy in GitHub": the fleet policy file, a validated diff of an edit, and the draft
// pull request that publishes it.
import type { ReactElement } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import { PolicyEditResultSchema, PolicySchema } from "../../operator-schemas";
import { errorLines, errorMessage, operatorApi } from "./api";
import { ErrorList } from "./error-list";
import { PowerQuickSwitch } from "./power-quick-switch";
import { A, Button, H2, Label, P, Pre, Section, Textarea } from "../ui/document";

interface PolicyHashes {
  readonly expected: string;
  /** Hash of the policy Signal is running; `null` when Signal does not report one. */
  readonly signal: string | null;
}

export interface PolicyState {
  /** `null` while the policy loads; a string when loading failed. */
  readonly hashes: PolicyHashes | string | null;
  /** Commit the edit is based on. */
  readonly base: string;
  readonly source: string;
  /** A preview or publish request is running. */
  readonly busy: boolean;
  /** Diff of the last validated edit; `null` once the source changes again. */
  readonly diff: string | null;
  /** The diff has been validated and not yet published. */
  readonly canPublish: boolean;
  readonly draftUrl: string | null;
  readonly errors: readonly string[];
  readonly load: () => Promise<void>;
  readonly setSource: (source: string) => void;
  /** Validate the edit and show its diff; with `publish`, also open the draft pull request. */
  readonly edit: (publish: boolean) => Promise<void>;
}

export type PolicyStore = StoreApi<PolicyState>;

const NO_PREVIEW = { diff: null, canPublish: false, draftUrl: null, errors: [] } as const;

export function createPolicyStore(): PolicyStore {
  return createStore<PolicyState>()((set, get) => ({
    hashes: null,
    base: "",
    source: "",
    busy: false,
    ...NO_PREVIEW,
    load: async (): Promise<void> => {
      try {
        const policy = await operatorApi("policy", PolicySchema);
        set({
          base: policy.base,
          source: policy.source,
          hashes: { expected: policy.expected_hash, signal: policy.signal_hash },
        });
      } catch (error) {
        set({ hashes: errorMessage(error) });
      }
    },
    setSource: (source): void => {
      set({ source, ...NO_PREVIEW });
    },
    edit: async (publish): Promise<void> => {
      set({ busy: true, ...NO_PREVIEW });
      try {
        const { base, source } = get();
        const result = await operatorApi("policy", PolicyEditResultSchema, {
          base,
          source,
          publish,
        });
        set({ diff: result.diff, canPublish: !publish, draftUrl: result.url ?? null });
      } catch (error) {
        set({ errors: errorLines(error) });
      } finally {
        set({ busy: false });
      }
    },
  }));
}

function PolicyStatus({ hashes }: { readonly hashes: PolicyState["hashes"] }): ReactElement {
  let content: ReactElement | string;
  if (hashes === null) content = "Loading policy…";
  else if (typeof hashes === "string") content = hashes;
  else if (hashes.signal === null) {
    content = `GitHub ${hashes.expected} · Signal policy hash unavailable`;
  } else {
    const drift = hashes.signal !== hashes.expected;
    content = (
      <>
        <strong className={drift ? "text-slate-warn-soft" : undefined}>
          {drift ? "Signal policy hash differs from GitHub" : "Signal policy matches GitHub"}
        </strong>
        {` · GitHub ${hashes.expected} · Signal ${hashes.signal}`}
      </>
    );
  }
  return (
    <P id="policy-state" className="wrap-anywhere" role="status">
      {content}
    </P>
  );
}

export function PolicySection({ store }: { readonly store: PolicyStore }): ReactElement {
  const state = useStore(store);
  const loaded = state.hashes !== null && typeof state.hashes !== "string";
  return (
    <Section aria-labelledby="policy-heading">
      <H2 id="policy-heading">Policy in GitHub</H2>
      <PolicyStatus hashes={state.hashes} />
      <form
        id="policy-form"
        hidden={!loaded}
        onSubmit={(event) => {
          event.preventDefault();
          void state.edit(false);
        }}
      >
        <PowerQuickSwitch
          source={state.source}
          disabled={state.busy}
          onUpdateSource={state.setSource}
        />
        <Label htmlFor="policy-source">Policy YAML</Label>
        <Textarea
          id="policy-source"
          rows={20}
          required
          spellCheck={false}
          aria-describedby="policy-errors"
          value={state.source}
          readOnly={state.busy}
          onChange={(event) => {
            state.setSource(event.currentTarget.value);
          }}
        />
        <ErrorList id="policy-errors" errors={state.errors} />
        <Button id="preview-policy" type="submit" disabled={state.busy}>
          Validate and preview diff
        </Button>
        <Pre id="policy-diff" hidden={state.diff === null}>
          {state.diff}
        </Pre>
        <Button
          id="publish-policy"
          type="button"
          hidden={!state.canPublish}
          disabled={state.busy}
          onClick={() => {
            void state.edit(true);
          }}
        >
          Open draft pull request
        </Button>
        <P id="policy-result" role="status">
          {state.draftUrl !== null && (
            <A href={state.draftUrl}>View draft pull request on GitHub</A>
          )}
        </P>
      </form>
    </Section>
  );
}
