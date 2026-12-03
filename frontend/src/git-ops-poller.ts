import { DEFAULT_FETCH_TIMEOUT_MS } from "./async-runtime";

export interface PollerOptions {
  readonly panel: HTMLElement;
  readonly intervalMs: number;
  readonly isPaused: () => boolean;
  readonly run: (signal: AbortSignal) => Promise<void>;
  readonly sseDebounceMs?: number;
  readonly timeoutMs?: number;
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

function attachHiddenAncestorObserver(
  panel: HTMLElement,
  onMutation: () => void,
): MutationObserver | null {
  if (typeof MutationObserver === "undefined") return null;
  const observer = new MutationObserver(onMutation);
  let current: HTMLElement | null = panel;
  while (current !== null && current !== document.body) {
    observer.observe(current, { attributes: true, attributeFilter: ["hidden"] });
    current = current.parentElement;
  }
  return observer;
}

class PanelPoller implements PollerHandle {
  private readonly options: PollerOptions;
  private readonly pollTimer: number;
  private readonly observer: MutationObserver | null;
  private disposed = false;
  private controller: AbortController | null = null;
  private sseTimer: number | undefined;
  private runTimer: number | undefined;

  constructor(options: PollerOptions) {
    this.options = options;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.observer =
      options.observeVisibilityAncestors !== false
        ? attachHiddenAncestorObserver(options.panel, () => {
            if (!this.options.panel.isConnected) this.dispose();
            else if (!isPanelVisible(this.options.panel)) this.abort();
            else if (!this.options.isPaused()) this.execute(false);
          })
        : null;
    this.pollTimer = window.setInterval(() => {
      this.execute(false);
    }, options.intervalMs);
    if (options.immediate !== false) this.execute(false);
  }

  private clearSseTimer(): void {
    window.clearTimeout(this.sseTimer);
    this.sseTimer = undefined;
  }

  private clearRunTimer(): void {
    window.clearTimeout(this.runTimer);
    this.runTimer = undefined;
  }

  private readonly onVisibilityChange = (): void => {
    if (!this.options.panel.isConnected) {
      this.dispose();
      return;
    }
    if (isPanelVisible(this.options.panel)) this.execute(false);
    else this.abort();
  };

  private execute(abortInFlight: boolean, ignorePause = false): void {
    if (this.disposed) return;
    if (!this.options.panel.isConnected) {
      this.dispose();
      return;
    }
    if (!isPanelVisible(this.options.panel) || (!ignorePause && this.options.isPaused())) return;
    if (this.controller !== null) {
      if (!abortInFlight) return;
      this.clearRunTimer();
      this.controller.abort();
    }
    const next = new AbortController();
    this.controller = next;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    if (timeoutMs > 0) {
      this.runTimer = window.setTimeout(() => {
        if (this.controller !== next) return;
        this.runTimer = undefined;
        this.controller = null;
        next.abort(
          new DOMException(`Poller run timed out after ${String(timeoutMs)}ms`, "AbortError"),
        );
      }, timeoutMs);
    }
    void this.options.run(next.signal).finally(() => {
      if (this.controller === next) {
        this.clearRunTimer();
        this.controller = null;
      }
    });
  }

  notify(): void {
    if (this.disposed) return;
    if (!this.options.panel.isConnected) {
      this.dispose();
      return;
    }
    if (!isPanelVisible(this.options.panel) || this.options.isPaused()) return;
    this.clearSseTimer();
    this.sseTimer = window.setTimeout(() => {
      this.sseTimer = undefined;
      this.execute(false);
    }, this.options.sseDebounceMs ?? 250);
  }

  triggerNow(triggerOptions?: {
    readonly abortInFlight?: boolean;
    readonly ignorePause?: boolean;
  }): void {
    this.execute(triggerOptions?.abortInFlight ?? false, triggerOptions?.ignorePause ?? false);
  }

  abort(): void {
    this.clearSseTimer();
    this.clearRunTimer();
    this.controller?.abort();
    this.controller = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort();
    window.clearInterval(this.pollTimer);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.observer?.disconnect();
  }
}

export function createPoller(options: PollerOptions): PollerHandle {
  return new PanelPoller(options);
}
