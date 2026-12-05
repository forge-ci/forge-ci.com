// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

import { placeChildren } from "./git-ops-dom";

function el(name: string): HTMLElement {
  const node = document.createElement("div");
  node.id = name;
  return node;
}

it("replaces stale children around a node that stays, without detaching it", () => {
  const parent = el("parent");
  const [oldQueue, kept, oldTail] = [el("old-queue"), el("kept"), el("old-tail")];
  parent.append(oldQueue, kept, oldTail);
  document.body.append(parent);
  const input = document.createElement("input");
  kept.append(input);
  input.focus();
  const removed = vi.spyOn(kept, "remove");
  const moved = vi.spyOn(parent, "insertBefore");

  const [newQueue, newTail] = [el("new-queue"), el("new-tail")];
  placeChildren(parent, [newQueue, kept, newTail]);

  expect([...parent.children].map((child) => child.id)).toEqual(["new-queue", "kept", "new-tail"]);
  expect(removed).not.toHaveBeenCalled();
  expect(moved.mock.calls.map(([node]) => node)).toEqual([newQueue, newTail]);
  expect(document.activeElement).toBe(input);

  placeChildren(parent, [kept]);
  expect([...parent.children]).toEqual([kept]);
  placeChildren(parent, []);
  expect(parent.childElementCount).toBe(0);
  parent.remove();
});
