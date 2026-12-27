import type { ComponentProps } from "react";
import { cn } from "../utils.ts";

/**
 * Text as it is, which scrolls in its place when there is more of it than fits. Whatever scrolls has to
 * be in a keyboard's reach (WCAG 2.1.1), and how long the text will be is not known here, so it always
 * is.
 */
export function ScrollText({ className, ...rest }: ComponentProps<"pre">) {
  return (
    <pre
      // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and a keyboard has to be able to
      tabIndex={0}
      className={cn("overflow-auto", className)}
      {...rest}
    />
  );
}
