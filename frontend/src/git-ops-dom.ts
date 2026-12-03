export interface TableColumnSpec {
  readonly key?: string;
  readonly className?: string;
}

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
  columns?: readonly TableColumnSpec[],
): HTMLElement {
  const scroll = node("div");
  scroll.className = "ops-scroll";
  const result = node("table");
  if (columns !== undefined && columns.length > 0) {
    const colgroup = node("colgroup");
    for (const spec of columns) {
      const col = node("col");
      if (spec.className !== undefined) col.className = spec.className;
      colgroup.append(col);
    }
    result.append(colgroup);
  }
  const heading = result.createTHead().insertRow();
  for (const [index, label] of headers.entries()) {
    const cell = node("th", label);
    cell.scope = "col";
    const spec = columns?.[index];
    if (spec?.className !== undefined) cell.className = spec.className;
    if (spec?.key !== undefined) cell.dataset["col"] = spec.key;
    heading.append(cell);
  }
  const body = result.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const [index, value] of row.entries()) {
      const td = tr.insertCell();
      const spec = columns?.[index];
      if (spec?.className !== undefined) td.className = spec.className;
      if (spec?.key !== undefined) td.dataset["col"] = spec.key;
      td.append(value);
    }
  }
  scroll.append(result);
  return scroll;
}

export function option(value: string, label: string): HTMLOptionElement {
  const item = node("option", label);
  item.value = value;
  return item;
}
