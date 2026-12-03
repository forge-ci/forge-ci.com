export interface PollerOptions {
  readonly panel: HTMLElement;
  readonly intervalMs: number;
  readonly isPaused: () => boolean;
  readonly run: (signal: AbortSignal) => Promise<void>;
  readonly sseDebounceMs?: number;
  readonly immediate?: boolean;
  readonly observeVisibilityAncestors?: boolean;
}

export interface PollerHandle {
  notify(): void;
  triggerNow(options?: { readonly abortInFlight?: boolean; readonly ignorePause?: boolean }): void;
  abort(): void;
  dispose(): void;
}

function isPanelVisible(panel: HTMLElement): boolean {
  return (
    panel.isConnected &&
    panel.closest("[hidden]") === null &&
    document.visibilityState === "visible"
  );
}

export function createPoller(options: PollerOptions): PollerHandle {
  const {
    panel,
    intervalMs,
    isPaused,
    run,
    sseDebounceMs = 250,
    immediate = true,
    observeVisibilityAncestors = true,
  } = options;

  let disposed = false;
  let controller: AbortController | null = null;
  let sseTimer: number | undefined;
  let observer: MutationObserver | null = null;

  function abort(): void {
    controller?.abort();
    controller = null;
  }

  function execute(abortInFlight: boolean, ignorePause = false): void {
    if (disposed) return;
    if (!panel.isConnected) {
      dispose();
      return;
    }
    if (!isPanelVisible(panel) || (!ignorePause && isPaused())) return;
    if (controller !== null) {
      if (!abortInFlight) return;
      controller.abort();
    }
    const next = new AbortController();
    controller = next;
    void run(next.signal).finally(() => {
      if (controller === next) controller = null;
    });
  }

  function onVisibilityChange(): void {
    if (!panel.isConnected) {
      dispose();
      return;
    }
    if (document.visibilityState === "visible") {
      execute(false);
    } else {
      abort();
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    abort();
    window.clearInterval(pollTimer);
    window.clearTimeout(sseTimer);
    sseTimer = undefined;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    observer?.disconnect();
    observer = null;
  }

  document.addEventListener("visibilitychange", onVisibilityChange);

  if (observeVisibilityAncestors && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (!panel.isConnected) {
        dispose();
        return;
      }
      if (isPanelVisible(panel) && !isPaused()) {
        execute(false);
      }
    });
    let current: HTMLElement | null = panel;
    while (current !== null && current !== document.body) {
      observer.observe(current, { attributes: true, attributeFilter: ["hidden"] });
      current = current.parentElement;
    }
  }

  const pollTimer = window.setInterval(() => {
    execute(false);
  }, intervalMs);

  if (immediate) {
    execute(false);
  }

  return {
    notify(): void {
      if (disposed) return;
      if (!panel.isConnected) {
        dispose();
        return;
      }
      if (!isPanelVisible(panel) || isPaused()) return;
      window.clearTimeout(sseTimer);
      sseTimer = window.setTimeout(() => {
        sseTimer = undefined;
        execute(false);
      }, sseDebounceMs);
    },
    triggerNow(triggerOptions?: {
      readonly abortInFlight?: boolean;
      readonly ignorePause?: boolean;
    }): void {
      execute(triggerOptions?.abortInFlight ?? false, triggerOptions?.ignorePause ?? false);
    },
    abort,
    dispose,
  };
}
