import * as v from "valibot";

import { parseValidatedJson } from "./api-validate";

const BuildEventSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
});

export function parseBuildEvent(data: string): string {
  return parseValidatedJson(data, BuildEventSchema, "build event").id;
}

export interface BuildVersionTrackerOptions {
  readonly isHidden?: () => boolean;
  readonly hasUnsavedInput?: () => boolean;
  readonly onUpdateAvailable: () => void;
  readonly onReload: () => void;
}

function defaultHasUnsavedInput(): boolean {
  const active = document.activeElement;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  ) {
    return true;
  }
  for (const field of document.querySelectorAll(
    'input:not([type="checkbox"]):not([type="radio"]), textarea',
  )) {
    if (
      (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
      field.value.trim() !== ""
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Tracks the server's frontend build fingerprint across reconnects and polls.
 *
 * Background tabs auto-reload on deploy so stale JS never lingers for days;
 * visible tabs surface a reload trigger and auto-reload once the user switches
 * away (unless an input contains text).
 */
export class BuildVersionTracker {
  private initialBuildId: string | null = null;
  private updateAvailable = false;
  private reloadTriggered = false;
  private readonly isHidden: () => boolean;
  private readonly hasUnsavedInput: () => boolean;
  private readonly onUpdateAvailable: () => void;
  private readonly onReload: () => void;

  constructor(options: BuildVersionTrackerOptions) {
    this.isHidden = options.isHidden ?? ((): boolean => document.visibilityState === "hidden");
    this.hasUnsavedInput = options.hasUnsavedInput ?? defaultHasUnsavedInput;
    this.onUpdateAvailable = options.onUpdateAvailable;
    this.onReload = options.onReload;
  }

  observe(buildId: string | null | undefined): void {
    const normalized = buildId?.trim() ?? "";
    if (normalized === "") return;
    if (this.initialBuildId === null) {
      this.initialBuildId = normalized;
      return;
    }
    if (normalized === this.initialBuildId) return;
    if (!this.updateAvailable) {
      this.updateAvailable = true;
      this.onUpdateAvailable();
    }
    this.maybeAutoReload();
  }

  onVisibilityChange(): void {
    if (this.updateAvailable) this.maybeAutoReload();
  }

  private maybeAutoReload(): void {
    if (this.reloadTriggered || !this.isHidden() || this.hasUnsavedInput()) return;
    this.reloadTriggered = true;
    this.onReload();
  }
}
