/**
 * What a turn's attachments hold, for an engine that takes them (ADR-0213). They are files of the
 * workspace, sent with a turn by their ids. Text goes in with the words, and a picture as itself; a
 * file that cannot go is refused by name, before the turn is on the transcript, because an agent that
 * is not shown something says nothing about it.
 */
import type { Db } from "@perch/db";
import type { SessionFile, SessionFileKind } from "@perch/events";
import { PerchError } from "../errors.ts";
import { getFile } from "../repos/files.ts";
import { canReadFile, visibleChannelIds } from "../repos/search.ts";
import { bodyOf } from "./files.ts";

/** The pictures every model that looks at pictures takes. */
const PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MB = 1024 * 1024;
const LIMITS: Record<SessionFileKind, number> = { text: MB / 4, image: 5 * MB };
/** They go to the runner in one message, a picture a third longer than it is. */
const TOGETHER = 8 * MB;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function size(bytes: number): string {
  return bytes < MB ? `${Math.round(bytes / 1024)} KB` : `${bytes / MB} MB`;
}

/** What a file says, or null for one that is not text. */
function textOf(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

export async function filesOfTurn(
  deps: { db: Db; filesDir: string },
  input: {
    workspaceId: string;
    userId: string;
    ids: readonly string[];
    /** What the session's engine takes. */
    takes: readonly SessionFileKind[];
  },
): Promise<SessionFile[]> {
  if (input.ids.length === 0) return [];
  const files: SessionFile[] = [];
  const scope = await visibleChannelIds(deps.db, input.workspaceId, input.userId);
  let together = 0;
  for (const id of input.ids) {
    const row = UUID.test(id) ? await getFile(deps.db, id) : null;
    const theirs =
      row?.workspaceId === input.workspaceId &&
      (await canReadFile(deps.db, row, { type: "user", id: input.userId }, scope));
    if (!row || !theirs) {
      throw PerchError.validation(`there is no file ${id} to attach`, { attachment: id });
    }
    const refused = (why: string) =>
      PerchError.validation(`${row.name} cannot go with a turn: ${why}`, {
        attachment: id,
        name: row.name,
      });
    const kind: SessionFileKind = PICTURES.has(row.mime) ? "image" : "text";
    if (!input.takes.includes(kind)) {
      throw refused(
        input.takes.length === 0
          ? "this session's engine takes no attachments, or its runner is older than this Perch"
          : "this session's agent takes no pictures",
      );
    }
    const bytes = Buffer.from(
      await bodyOf({ db: { db: deps.db }, env: { filesDir: deps.filesDir } }, row).arrayBuffer(),
    );
    const data = kind === "image" ? bytes.toString("base64") : textOf(bytes);
    if (data === null) throw refused("it is neither text nor a picture an agent can be shown");
    if (bytes.length > LIMITS[kind]) {
      throw refused(`${kind === "text" ? "text" : "a picture"} may have ${size(LIMITS[kind])}`);
    }
    together += bytes.length;
    if (together > TOGETHER) throw refused(`a turn's files may have ${size(TOGETHER)} together`);
    files.push({ name: row.name, kind, mime: row.mime, data });
  }
  return files;
}
