// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { BuildVersionTracker, parseBuildEvent } from "./build-version";

describe("BuildVersionTracker", () => {
  it("parses valid SSE build events and rejects malformed payloads", () => {
    expect(parseBuildEvent('{"id":"abcdef1234567890"}')).toBe("abcdef1234567890");
    expect(() => parseBuildEvent('{"id":""}')).toThrow();
    expect(() => parseBuildEvent("not-json")).toThrow();
  });

  it("auto-reloads hidden tabs immediately on deploy drift", () => {
    const onUpdateAvailable = vi.fn();
    const onReload = vi.fn();
    const tracker = new BuildVersionTracker({
      isHidden: (): boolean => true,
      hasUnsavedInput: (): boolean => false,
      onUpdateAvailable,
      onReload,
    });

    tracker.observe("build-v1");
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();

    tracker.observe("build-v1");
    expect(onUpdateAvailable).not.toHaveBeenCalled();

    tracker.observe("build-v2");
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onReload).toHaveBeenCalledTimes(1);

    // Subsequent observations do not trigger duplicate reloads.
    tracker.observe("build-v3");
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("notifies visible tabs without reloading until hidden with no unsaved input", () => {
    let hidden = false;
    let unsaved = true;
    const onUpdateAvailable = vi.fn();
    const onReload = vi.fn();
    const tracker = new BuildVersionTracker({
      isHidden: (): boolean => hidden,
      hasUnsavedInput: (): boolean => unsaved,
      onUpdateAvailable,
      onReload,
    });

    tracker.observe("build-v1");
    tracker.observe("build-v2");
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onReload).not.toHaveBeenCalled();

    // Still holds reload while user has unsaved input even if tab is hidden.
    hidden = true;
    tracker.onVisibilityChange();
    expect(onReload).not.toHaveBeenCalled();

    // Once input is cleared and tab hides, reloads cleanly.
    unsaved = false;
    tracker.onVisibilityChange();
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
