// The operator console (`/v2/operator`): fleet policy, routing overrides and the artifact
// cache janitor. The server only serves the page to operators.
import { StrictMode, type ReactElement } from "react";
import { createRoot } from "react-dom/client";

import { AsyncLoop } from "../../async-runtime";
import { createJanitorStore, JanitorSection, type JanitorStore } from "./janitor";
import { createPolicyStore, PolicySection, type PolicyStore } from "./policy";
import { RoutingSections } from "./routing";
import { createRoutingStore, type RoutingStore } from "./routing-store";
import { H1 } from "../ui/document";

export interface OperatorStores {
  readonly policy: PolicyStore;
  readonly routing: RoutingStore;
  readonly janitor: JanitorStore;
}

export function OperatorPage({ stores }: { readonly stores: OperatorStores }): ReactElement {
  return (
    <>
      <H1>Fleet policy</H1>
      <PolicySection store={stores.policy} />
      <RoutingSections store={stores.routing} />
      <JanitorSection store={stores.janitor} />
    </>
  );
}

/** Render the console into `main` and start its reads. */
export function startOperator(main: HTMLElement): void {
  const stores: OperatorStores = {
    policy: createPolicyStore(),
    routing: createRoutingStore(),
    janitor: createJanitorStore(),
  };
  createRoot(main).render(
    <StrictMode>
      <OperatorPage stores={stores} />
    </StrictMode>,
  );
  void stores.policy.getState().load();
  void stores.routing.getState().loadAudit();
  void stores.janitor.getState().loadStatus();
  // An override ends when its expiry passes, without another read.
  const expiry = new AsyncLoop({
    intervalMs: 1000,
    run: (): void => {
      stores.routing.getState().tick();
    },
  });
  window.addEventListener("pagehide", () => {
    expiry.dispose();
    stores.routing.getState().dispose();
  });
}
