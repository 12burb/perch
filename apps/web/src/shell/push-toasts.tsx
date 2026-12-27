import { Button, t } from "@perch/ui";
import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AppLink } from "../components/app-link.tsx";
import { onPush, type PushNote } from "../lib/push.ts";

/** How long a note stays: long enough to be read twice, and it is in the Inbox after that. */
export const TOAST_MS = 8_000;

/** Whether a note is about the channel that is open: what it says is on the page already. */
export function isAbout(note: Pick<PushNote, "url">, pathname: string): boolean {
  return new URL(note.url, "https://perch.invalid").pathname === pathname;
}

/**
 * What a push says while the tab is open (task 2.3; ADR-0215). The browser draws its own notification
 * when Perch is in the background; when it is not, the worker passes the message to the page and this
 * says it in place, where it can be followed with one tap. On a phone it is at the top: the tab bar
 * and the composer are at the bottom, under somebody's thumb.
 *
 * It is a live region, so a screen reader hears the message arrive rather than finding it later.
 */
export function PushToasts() {
  const [notes, setNotes] = useState<PushNote[]>([]);
  const { pathname } = useLocation();
  const here = useRef(pathname);
  here.current = pathname;
  /** Whoever is on it, with a pointer or the keyboard, is reading it. */
  const [held, setHeld] = useState(false);

  useEffect(
    () =>
      onPush((note) => {
        if (isAbout(note, here.current)) return;
        // One per tag, newest first: ten mentions in a channel are one line, not ten.
        setNotes((current) => [note, ...current.filter((old) => old.tag !== note.tag)].slice(0, 3));
      }),
    [],
  );
  // The last one there goes first, and each has its time again after somebody has let go of them.
  useEffect(() => {
    if (held || notes.length === 0) return;
    const timer = setTimeout(() => setNotes((current) => current.slice(0, -1)), TOAST_MS);
    return () => clearTimeout(timer);
  }, [held, notes]);

  const dismiss = (tag: string) => {
    setNotes((current) => current.filter((old) => old.tag !== tag));
    setHeld(false);
  };
  if (notes.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t("push.arrived")}
      data-testid="push-toasts"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className="pointer-events-none fixed inset-x-2 top-2 z-50 flex flex-col gap-2 md:top-auto md:right-4 md:bottom-2 md:left-auto md:w-80"
    >
      {notes.map((note) => (
        <div
          key={note.tag}
          data-testid="push-toast"
          className="pointer-events-auto rounded border border-border bg-surface p-2 shadow-md"
        >
          <p className="font-medium text-sm">{note.title}</p>
          <p className="text-sm text-fg-muted">{note.body}</p>
          <div className="mt-1 flex items-center gap-3">
            <AppLink
              href={note.url}
              className="flex items-center text-sm text-accent underline max-md:min-h-touch max-md:min-w-touch"
              onClick={() => dismiss(note.tag)}
            >
              {t("push.open")}
            </AppLink>
            <Button size="compact" variant="ghost" onClick={() => dismiss(note.tag)}>
              {t("common.dismiss")}
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
