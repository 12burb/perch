/**
 * Who is writing here right now (spec §4, §5.2 "typing"; ADR-0215). The api says it on the channel's
 * own topic, which is listened to while the channel is on screen, and nothing says that somebody has
 * stopped: a few seconds without a word of it do.
 */
import "@perch/ui/i18n/chat";
import { t } from "@perch/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { getSocket } from "../lib/ws.ts";

/** How often one's own typing is told: the api passes on no more than one in a second and a half. */
const TELL_MS = 2_000;
/** How long somebody is writing after the last that was heard of it. */
export const QUIET_MS = 5_000;

type Writing = { memberId: string; threadRootId: string | null };

/** Everybody else who is writing in this channel, and where in it. */
export function useWriting(input: { channelId: string; myId: string; on: boolean }): Writing[] {
  const { channelId, myId, on } = input;
  const [writing, setWriting] = useState<Writing[]>([]);
  useEffect(() => {
    if (!on) return;
    const topic = `channel:${channelId}`;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const quiet = (memberId: string) => {
      clearTimeout(timers.get(memberId));
      timers.delete(memberId);
      setWriting((all) => all.filter((one) => one.memberId !== memberId));
    };
    const socket = getSocket();
    socket.subscribe(topic);
    const off = socket.onEvent((envelope) => {
      // What they were writing has been said.
      if (envelope.type === "message.created") {
        const { authorId } = envelope.payload as { authorId: string };
        if (timers.has(authorId)) quiet(authorId);
        return;
      }
      if (envelope.type !== "typing" || envelope.topic !== topic) return;
      const { memberId, threadRootId = null } = envelope.payload as {
        memberId: string;
        threadRootId?: string;
      };
      if (memberId === myId) return;
      clearTimeout(timers.get(memberId));
      timers.set(
        memberId,
        setTimeout(() => quiet(memberId), QUIET_MS),
      );
      setWriting((all) => [
        ...all.filter((one) => one.memberId !== memberId),
        { memberId, threadRootId },
      ]);
    });
    return () => {
      off();
      socket.unsubscribe(topic);
      for (const timer of timers.values()) clearTimeout(timer);
      setWriting([]);
    };
  }, [channelId, myId, on]);
  return writing;
}

/** Tells the others that this person is writing, now and then for as long as they are. */
export function useTellTyping(channelId: string, threadRootId?: string | null): () => void {
  const told = useRef(0);
  return useCallback(() => {
    const now = Date.now();
    if (now - told.current < TELL_MS) return;
    told.current = now;
    getSocket().typing(channelId, threadRootId ?? undefined);
  }, [channelId, threadRootId]);
}

/** The line above a composer. It has its room whether or not anybody writes, so nothing moves. */
export function WritingLine(props: { names: string[] }) {
  const [first, second] = props.names;
  return (
    <p role="status" data-testid="typing" className="h-5 truncate text-sm text-fg-muted">
      {props.names.length > 2
        ? t("chat.typingMany")
        : second
          ? t("chat.typingTwo", { name: first ?? "", other: second })
          : first
            ? t("chat.typingOne", { name: first })
            : null}
    </p>
  );
}
