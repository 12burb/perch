/** The page's outbox: how it reaches the api, and what tells it that the connection is back. */
import { api, unwrap } from "../lib/api.ts";
import { getSocket } from "../lib/ws.ts";
import { inChat } from "./chats.ts";
import { Outbox, type Unsent } from "./outbox.ts";

/** An answer that has not come by now is not coming: phones leave requests hanging for minutes. */
export const NO_ANSWER_MS = 30_000;

async function post(message: Unsent) {
  return unwrap(
    await api.POST("/api/workspaces/{ws}/channels/{channel}/messages", {
      params: { path: { ws: message.workspaceId, channel: message.channelId } },
      body: {
        ...(message.files.length > 0
          ? {
              blocks: [
                ...(message.text ? [{ type: "text", text: message.text }] : []),
                ...message.files.map((file) => ({ type: "file", fileId: file.id })),
              ],
            }
          : { text: message.text }),
        ...inChat({ rootId: message.threadRootId }),
        ...(message.inChannel ? { in_channel: true } : {}),
        client_id: message.clientId,
      },
      signal: AbortSignal.timeout(NO_ANSWER_MS),
    }),
  );
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

let shared: Outbox | null = null;

export function getOutbox(): Outbox {
  shared ??= new Outbox({ post, storage: storage() });
  return shared;
}

/** Forgets what is in memory (tests; a page that is left does it by itself). */
export function resetOutbox(): void {
  shared = null;
}

/**
 * Sends what this person had not sent yet, and keeps at it for as long as they are signed in here,
 * whichever screen they are on.
 */
export function openOutbox(userId: string): () => void {
  const outbox = getOutbox();
  outbox.open(userId);
  const back = () => outbox.connected();
  const seen = () => {
    if (document.visibilityState === "visible") back();
  };
  const elsewhere = (event: StorageEvent) => outbox.elsewhere(event.key, event.newValue);
  window.addEventListener("online", back);
  window.addEventListener("storage", elsewhere);
  document.addEventListener("visibilitychange", seen);
  const off = getSocket().onEvent((envelope) => {
    if (envelope.type === "hello") back();
  });
  return () => {
    window.removeEventListener("online", back);
    window.removeEventListener("storage", elsewhere);
    document.removeEventListener("visibilitychange", seen);
    off();
  };
}
