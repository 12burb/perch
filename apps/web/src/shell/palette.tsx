import type { CommandPalette } from "@perch/ui/palette";
import { type ComponentProps, useEffect, useState } from "react";

type View = typeof CommandPalette;
const loadPalette = async (): Promise<View> => (await import("@perch/ui/palette")).CommandPalette;

/**
 * The command palette, a chunk that comes after the first paint. Nobody asked for it yet, so when it
 * does not come, with no connection or in the middle of an upgrade, the page goes on without it, and
 * the next ⌘K asks for it again.
 */
export function Palette(props: ComponentProps<View> & { load?: () => Promise<View> }) {
  const { load = loadPalette, ...rest } = props;
  const [View, setView] = useState<View | null>(null);
  const wanted = View === null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: opening it is what asks again
  useEffect(() => {
    if (!wanted) return;
    let left = false;
    load().then(
      (view) => {
        if (!left) setView(() => view);
      },
      () => {},
    );
    return () => {
      left = true;
    };
  }, [wanted, props.open, load]);
  return View ? <View {...rest} /> : null;
}
