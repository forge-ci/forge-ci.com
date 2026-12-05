// Live-stream state shared by legacy modules and React views.
//
// One store per page owns the stream cursors and the connection flag. The
// page's single `/api/stream` connection reports into it; views read it with
// `useStreamStore(selector)` so only the components whose slice changed render.
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import {
  INITIAL_CURSORS,
  reduceStreamEvent,
  shouldApplyHistory,
  shouldApplyHosts,
  type StreamCursors,
  type StreamDecision,
  type StreamEvent,
  type StreamVersion,
} from "./version";

export interface StreamState {
  readonly connected: boolean;
  readonly cursors: StreamCursors;
  /** Run one stream event through the version reducer and keep the resulting cursors. */
  readonly receive: (event: StreamEvent) => StreamDecision;
  /** Record a host list response; false means the response is stale and must be dropped. */
  readonly adoptHosts: (served: StreamVersion | null) => boolean;
  /** Record a history response; false means the response is stale and must be dropped. */
  readonly adoptHistory: (served: StreamVersion | null) => boolean;
  readonly setConnected: (connected: boolean) => void;
}

export type StreamStore = StoreApi<StreamState>;

export function createStreamStore(): StreamStore {
  return createStore<StreamState>()((set, get) => ({
    connected: false,
    cursors: INITIAL_CURSORS,
    receive: (event): StreamDecision => {
      const decision = reduceStreamEvent(get().cursors, event);
      if (decision.version !== null) set({ cursors: decision.cursors });
      return decision;
    },
    adoptHosts: (served): boolean => {
      const { cursors } = get();
      if (!shouldApplyHosts(cursors, served)) return false;
      if (served !== null) set({ cursors: { ...cursors, hosts: served } });
      return true;
    },
    adoptHistory: (served): boolean => {
      const { cursors } = get();
      if (!shouldApplyHistory(cursors, served)) return false;
      set({ cursors: { ...cursors, history: served } });
      return true;
    },
    setConnected: (connected): void => {
      if (get().connected !== connected) set({ connected });
    },
  }));
}

/** The store for the page's one stream connection. */
export const streamStore: StreamStore = createStreamStore();

export function useStreamStore<T>(
  selector: (state: StreamState) => T,
  store: StreamStore = streamStore,
): T {
  return useStore(store, selector);
}
