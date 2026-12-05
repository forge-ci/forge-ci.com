// A bridge for DOM that a legacy module still builds.
//
// Use it only where a React view needs a fragment owned by a view that has not
// been ported yet. Delete each use when that view moves to React.
import { useLayoutEffect, useRef, type ReactElement } from "react";

/** Render the node `build()` returns. It is rebuilt whenever `build` changes. */
export function LegacyNode(props: { readonly build: () => Node | null }): ReactElement {
  const { build } = props;
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = build();
    host.current?.replaceChildren(...(node === null ? [] : [node]));
  }, [build]);
  // `contents` keeps this wrapper out of the layout.
  return <div ref={host} className="contents" />;
}
