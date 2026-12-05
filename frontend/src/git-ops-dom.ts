export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function option(value: string, label: string): HTMLOptionElement {
  const item = node("option", label);
  item.value = value;
  return item;
}

export function qs<T extends Element>(
  root: ParentNode,
  selector: string,
  ctor: abstract new (...args: never[]) => T,
): T | null {
  const match = root.querySelector(selector);
  return match instanceof ctor ? match : null;
}

export function qsa<T extends Element>(
  root: ParentNode,
  selector: string,
  ctor: abstract new (...args: never[]) => T,
): T[] {
  const matches: T[] = [];
  for (const el of root.querySelectorAll(selector)) {
    if (el instanceof ctor) matches.push(el);
  }
  return matches;
}
