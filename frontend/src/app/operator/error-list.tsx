import type { ReactElement } from "react";
import { Li, Ul } from "../ui/document";

/** Errors of a form or an action, announced when they change. */
export function ErrorList(props: {
  readonly id: string;
  readonly errors: readonly string[];
}): ReactElement {
  return (
    <Ul id={props.id} className="text-slate-warn-soft" aria-live="polite">
      {props.errors.map((error, index) => (
        // Two fields can fail with the same text, so the position is part of the key.
        <Li key={`${String(index)}:${error}`}>{error}</Li>
      ))}
    </Ul>
  );
}
