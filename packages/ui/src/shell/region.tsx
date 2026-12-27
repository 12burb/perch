/**
 * What a region of the shell holds, wherever the shell puts it. The sidebar and the panel stand beside
 * the page on a desk and lie over it as sheets on a phone, which are two places in the tree: drawn in
 * them, everything typed in the panel would be gone when a phone is turned on its side. So the content
 * is drawn once, into an element of its own, and that element is what moves.
 */
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type Region = {
  /** Where it goes. The shell draws it in one place at a time, or in none while it is folded away. */
  place: ReactNode;
  /** The content itself: drawn beside the places, seen in the one that is there. */
  content: ReactNode;
  /** Whether somebody was in it when the width was last crossed. */
  inUse: boolean;
};

export function useRegion(content: ReactNode, mobile: boolean): Region {
  const [host] = useState(() => {
    const element = document.createElement("div");
    // No box of its own: what is in it is laid out as if it were straight in the region.
    element.className = "contents";
    return element;
  });
  const [placed, setPlaced] = useState(false);
  /** In sight when the width was crossed and not yet again since: it stays, with what it holds. */
  const [kept, setKept] = useState(false);
  const [inUse, setInUse] = useState(false);
  const focus = useRef<Element | null>(null);
  const [width, setWidth] = useState(mobile);
  if (width !== mobile) {
    const active = document.activeElement;
    focus.current = active && host.contains(active) ? active : null;
    setWidth(mobile);
    setKept(placed || kept);
    setInUse(focus.current !== null);
  } else if (kept && !content) setKept(false);

  const onPlace = useCallback(
    (at: HTMLElement | null) => {
      setPlaced(at !== null);
      if (!at) return;
      at.appendChild(host);
      setKept(false);
      if (focus.current instanceof HTMLElement) focus.current.focus();
      focus.current = null;
    },
    [host],
  );
  return {
    place: <Place onPlace={onPlace} />,
    content: content && (placed || kept) ? createPortal(content, host) : null,
    inUse,
  };
}

function Place(props: { onPlace: (at: HTMLElement | null) => void }) {
  const { onPlace } = props;
  const at = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    onPlace(at.current);
    return () => onPlace(null);
  }, [onPlace]);
  return <div ref={at} className="contents" />;
}
