export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function table(
  headers: readonly string[],
  rows: readonly (readonly (string | Node)[])[],
): HTMLElement {
  const scroll = node("div");
  scroll.className = "ops-scroll";
  const result = node("table");
  const heading = result.createTHead().insertRow();
  for (const label of headers) {
    const cell = node("th", label);
    cell.scope = "col";
    heading.append(cell);
  }
  const body = result.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value);
  }
  scroll.append(result);
  return scroll;
}

export function option(value: string, label: string): HTMLOptionElement {
  const item = node("option", label);
  item.value = value;
  return item;
}
