// Let the `style` prop carry CSS custom properties: style={{ "--fill-pct": "40%" }}.
import "react";

declare module "react" {
  // Merging into React's interface needs an index signature, not a Record alias.
  // eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
  interface CSSProperties {
    [property: `--${string}`]: string | undefined;
  }
}
