// @vitest-environment happy-dom
import type { ReactElement } from "react";
import { expect, it } from "vitest";

import { mountIsland } from "./island";

function Rows({ names }: { readonly names: readonly string[] }): ReactElement {
  return (
    <ul>
      {names.map((name) => (
        <li key={name}>
          <button type="button">{name}</button>
        </li>
      ))}
    </ul>
  );
}

it("renders synchronously and keeps keyed nodes and focus across reorders", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const island = mountIsland(container, (props: { readonly names: readonly string[] }) => (
    <Rows names={props.names} />
  ));

  island.render({ names: ["a", "b", "c"] });
  const before = [...container.querySelectorAll("button")];
  expect(before.map((button) => button.textContent)).toEqual(["a", "b", "c"]);
  before[2]?.focus();

  island.render({ names: ["c", "a"] });
  const after = [...container.querySelectorAll("button")];
  expect(after.map((button) => button.textContent)).toEqual(["c", "a"]);
  expect(after[0]).toBe(before[2]);
  expect(after[1]).toBe(before[0]);
  expect(document.activeElement).toBe(before[2]);

  island.unmount();
  expect(container.childElementCount).toBe(0);
  island.render({ names: ["z"] });
  expect(container.childElementCount).toBe(0);
  container.remove();
});
