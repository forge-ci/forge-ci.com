// React islands inside pages that legacy modules still own.
//
// A legacy module creates one long-lived container, mounts an island into it
// once, and then pushes new props with `render()`. The island keeps its DOM
// nodes between updates (React keys, not positions), so focus, selection and
// running animations survive a refresh.
import { StrictMode, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

export interface Island<Props> {
  /** Render with new props. The DOM is up to date when this returns. */
  render(props: Props): void;
  unmount(): void;
}

/** `View` is rendered as a component, so it may use hooks. */
export function mountIsland<Props extends object>(
  container: Element,
  View: (props: Props) => ReactElement,
): Island<Props> {
  const root = createRoot(container);
  let mounted = true;
  return {
    render(props: Props): void {
      if (!mounted) return;
      // Legacy callers measure and animate rows right after rendering.
      flushSync(() => {
        root.render(
          <StrictMode>
            <View {...props} />
          </StrictMode>,
        );
      });
    },
    unmount(): void {
      if (!mounted) return;
      mounted = false;
      root.unmount();
    },
  };
}
