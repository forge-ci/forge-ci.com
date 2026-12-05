import type { ReactElement } from "react";

/** Errors of a form or an action, announced when they change. */
export function ErrorList(props: {
  readonly id: string;
  readonly errors: readonly string[];
}): ReactElement {
  return (
    <ul id={props.id} className="operator-errors" aria-live="polite">
      {props.errors.map((error, index) => (
        // Two fields can fail with the same text, so the position is part of the key.
        <li key={`${String(index)}:${error}`}>{error}</li>
      ))}
    </ul>
  );
}
