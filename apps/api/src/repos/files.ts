/**
 * The `files` rows and what points at them (spec §5.2, §6; task 2.3). A file is there for as long as a
 * message has it: the last one that loses it, by being deleted or edited, takes the file along, and
 * the nightly sweep takes the bytes (services/files.ts; ADR-0221).
 */
import { type Db, type FileRow, type MessageBlock, schema } from "@perch/db";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

const { files, messages } = schema;

export async function getFile(db: Db, id: string): Promise<FileRow | null> {
  const [row] = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), isNull(files.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * The file ids a message's blocks point at, in the order the blocks are in: a file somebody attached,
 * and the pictures of a preflight card. `says` and `filesSaidIn` ask the database the same thing.
 */
export function fileIdsIn(rows: { blocks: MessageBlock[] }[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    for (const block of row.blocks) {
      if (block.type === "file") ids.add(block.fileId);
      if (block.type !== "preflight_card") continue;
      for (const { fileId } of block.rows) if (fileId) ids.add(fileId);
    }
  }
  return [...ids];
}

/**
 * This message points at this one file. Containment, which the index on the blocks answers, unless the
 * query has a `limit`: then Postgres reads the messages themselves, in the hope of an early one.
 */
export function says(fileId: string) {
  const file = [{ type: "file", fileId }];
  const picture = [{ type: "preflight_card", rows: [{ fileId }] }];
  return or(
    sql`${messages.blocks} @> ${sql.param(file, messages.blocks)}`,
    sql`${messages.blocks} @> ${sql.param(picture, messages.blocks)}`,
  );
}

/**
 * The ids of the files these messages point at, as a subquery. The index finds the messages with any
 * file, and those are gone through once however many files are asked about: containment looks at every
 * message again for each.
 */
export function filesSaidIn(db: Db, where: SQL | undefined) {
  return db
    .select({ fileId: sql<string>`said.file_id` })
    .from(messages)
    .crossJoin(
      sql`lateral (
        select jsonb_path_query(${messages.blocks}, '$[*] ? (@.type == "file").fileId') #>> '{}'
        union all
        select jsonb_path_query(${messages.blocks}, '$[*] ? (@.type == "preflight_card").rows[*].fileId') #>> '{}'
      ) as said(file_id)`,
    )
    .where(
      and(
        isNull(messages.deletedAt),
        or(
          sql`${messages.blocks} @> '[{"type":"file"}]'`,
          sql`${messages.blocks} @> '[{"type":"preflight_card"}]'`,
        ),
        where,
      ),
    );
}

/** The files a page of a workspace's messages points at, for the client to draw without asking again. */
export async function filesByIds(
  db: Db,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, FileRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(files).where(theirs(workspaceId, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The same for a message about to be written: the rows are held until its transaction ends, so none
 * of them is taken away (`releaseFiles`) between the look and the message that names it.
 */
export async function holdFiles(
  tx: Db,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, FileRow>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(files)
    .where(theirs(workspaceId, ids))
    .orderBy(asc(files.id))
    .for("share");
  return new Map(rows.map((row) => [row.id, row]));
}

function theirs(workspaceId: string, ids: string[]) {
  return and(inArray(files.id, ids), eq(files.workspaceId, workspaceId), isNull(files.deletedAt));
}

/** No message that is still there has this file. */
function unsaid(db: Db) {
  return notExists(
    filesSaidIn(
      db,
      and(eq(messages.workspaceId, files.workspaceId), sql`said.file_id = ${files.id}::text`),
    ),
  );
}

/**
 * Lets go of those of these files that no message has any more, and says which. The rows are locked
 * before the messages are looked through, so a message that is naming one right now is waited for.
 */
export async function releaseFiles(db: Db, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  return db.transaction(async (tx) => {
    const held = await tx
      .select({ id: files.id })
      .from(files)
      .where(and(inArray(files.id, ids), isNull(files.deletedAt)))
      .orderBy(asc(files.id))
      .for("update");
    if (held.length === 0) return [];
    const gone = await tx
      .update(files)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          inArray(
            files.id,
            held.map((row) => row.id),
          ),
          unsaid(tx),
        ),
      )
      .returning({ id: files.id });
    return gone.map((row) => row.id);
  });
}

/** Files older than this that no message has: an upload nobody went on to post. */
export async function unsaidFiles(db: Db, before: Date, limit: number): Promise<string[]> {
  const rows = await db
    .select({ id: files.id })
    .from(files)
    .where(and(isNull(files.deletedAt), lt(files.createdAt, before), unsaid(db)))
    .limit(limit);
  return rows.map((row) => row.id);
}

/** A page of the files that are let go of and still have their bytes, in the order of their ids. */
export async function releasedFiles(
  db: Db,
  after: string | null,
  limit: number,
): Promise<Pick<FileRow, "id" | "storageKey">[]> {
  return db
    .select({ id: files.id, storageKey: files.storageKey })
    .from(files)
    .where(and(isNotNull(files.deletedAt), after ? gt(files.id, after) : undefined))
    .orderBy(asc(files.id))
    .limit(limit);
}

export async function deleteFileRow(db: Db, id: string): Promise<void> {
  await db.delete(files).where(eq(files.id, id));
}
