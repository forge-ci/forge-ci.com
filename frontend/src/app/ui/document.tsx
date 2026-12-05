// Text and form elements of the document-style pages: the run explorer, the operator
// console and the tenant console. Tailwind's preflight removes every browser default,
// so each element says here what it looks like. Sizes in `em` follow the HTML defaults.
import type { ComponentProps, ReactElement } from "react";

import { cn } from "../cn";

export function H1(props: ComponentProps<"h1">): ReactElement {
  return (
    <h1 {...props} className={cn("my-[0.67em] text-[2em] font-bold", props.className)}>
      {props.children}
    </h1>
  );
}

export function H2(props: ComponentProps<"h2">): ReactElement {
  return (
    <h2 {...props} className={cn("my-[0.83em] text-[1.5em] font-bold", props.className)}>
      {props.children}
    </h2>
  );
}

export function H3(props: ComponentProps<"h3">): ReactElement {
  return (
    <h3 {...props} className={cn("my-[1em] text-[1.17em] font-bold", props.className)}>
      {props.children}
    </h3>
  );
}

export function P(props: ComponentProps<"p">): ReactElement {
  return <p {...props} className={cn("my-4", props.className)} />;
}

export function A(props: ComponentProps<"a">): ReactElement {
  return (
    <a {...props} className={cn("text-slate-link underline", props.className)}>
      {props.children}
    </a>
  );
}

export function Ul(props: ComponentProps<"ul">): ReactElement {
  return <ul {...props} className={cn("my-4 list-disc pl-10", props.className)} />;
}

export function Ol(props: ComponentProps<"ol">): ReactElement {
  return <ol {...props} className={cn("my-4 list-decimal pl-10", props.className)} />;
}

export function Li(props: ComponentProps<"li">): ReactElement {
  return <li {...props} className={cn("my-[0.45rem]", props.className)} />;
}

/** A page section of the consoles, set apart from its neighbors. */
export function Section(props: ComponentProps<"section">): ReactElement {
  return <section {...props} className={cn("my-8", props.className)} />;
}

export function Pre(props: ComponentProps<"pre">): ReactElement {
  return (
    <pre
      {...props}
      className={cn(
        "my-4 max-h-[calc(30rem+2px)] min-h-[calc(7rem+2px)] overflow-auto border border-slate-border",
        "bg-slate-surface p-4 font-[monospace] text-[13px] wrap-anywhere whitespace-pre-wrap",
        props.className,
      )}
    />
  );
}

export function Table(props: ComponentProps<"table">): ReactElement {
  return <table {...props} className={cn("my-4 border-collapse", props.className)} />;
}

const CELL = "border-b border-slate-border p-[0.6rem] text-left";

export function Th(props: ComponentProps<"th">): ReactElement {
  return <th {...props} className={cn(CELL, "font-bold", props.className)} />;
}

export function Td(props: ComponentProps<"td">): ReactElement {
  return <td {...props} className={cn(CELL, props.className)} />;
}

// Form controls sit one per line, like the labels above them.
const FIELD = "my-2 block";
const CONTROL = cn(
  FIELD,
  // One pixel more than 0.45rem, so a control is as tall as the browser's own with its 2px border.
  "rounded-[3px] border border-slate-border bg-slate-surface p-[calc(0.45rem+1px)] text-slate-ink",
  "disabled:opacity-60",
);

export function Label(props: ComponentProps<"label">): ReactElement {
  // Each caller names the control with `htmlFor` or wraps it.
  // eslint-disable-next-line jsx-a11y/label-has-associated-control
  return <label {...props} className={cn(FIELD, props.className)} />;
}

export function Input(props: ComponentProps<"input">): ReactElement {
  return <input {...props} className={cn(CONTROL, props.className)} />;
}

export function Select(props: ComponentProps<"select">): ReactElement {
  return <select {...props} className={cn(CONTROL, props.className)} />;
}

export function Button(props: ComponentProps<"button">): ReactElement {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        CONTROL,
        "enabled:cursor-pointer enabled:hover:bg-slate-match",
        props.className,
      )}
    />
  );
}

export function Textarea(props: ComponentProps<"textarea">): ReactElement {
  return (
    <textarea
      {...props}
      className={cn(
        "block w-full rounded-[3px] border border-slate-border bg-slate-surface p-3",
        "font-[family-name:ui-monospace,monospace] text-[0.9rem]/[1.5]",
        props.className,
      )}
    />
  );
}

export function Fieldset(props: ComponentProps<"fieldset">): ReactElement {
  return (
    <fieldset
      {...props}
      className={cn(
        "my-4 max-w-[32rem] rounded-[3px] border border-slate-border px-3 pt-1 pb-2",
        props.className,
      )}
    />
  );
}

export function Legend(props: ComponentProps<"legend">): ReactElement {
  return <legend {...props} className={cn("px-1", props.className)} />;
}
