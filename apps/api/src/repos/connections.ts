/**
 * Connections and their grants (spec §6 connections, connection_grants, oauth_clients; task 1.16).
 * The ciphertext never leaves this file except to the vault: every read a caller gets goes through
 * the service, which strips it.
 */
import {
  type Connection,
  type ConnectionGrant,
  type ConnectionKind,
  type ConnectionMetadata,
  type ConnectionOwner,
  type ConnectionStatus,
  type Db,
  type GrantSubject,
  type OauthClient,
  schema,
} from "@perch/db";
import { and, asc, desc, eq, exists, isNull, ne, notExists, or, sql } from "drizzle-orm";

const { codingSessions, connectionGrants, connections, memberships, oauthClients } = schema;

/**
 * Who hears what becomes of a connection: the workspace of one of its own, and of a person's own
 * that person alone. It is invisible to everybody else, and so is what is done with it.
 */
export function topicsOf(row: Pick<Connection, "ownerType" | "ownerId" | "workspaceId">): string[] {
  return [row.ownerType === "user" ? `inbox:${row.ownerId}` : `ws:${row.workspaceId}`];
}

/**
 * Whether there is a point in using it. One whose provider could not be reached a moment ago is as
 * good as any (ADR-0222).
 */
export function isUsable(row: Pick<Connection, "status">): boolean {
  return row.status === "active" || row.status === "unreachable";
}

export async function insertConnection(
  db: Db,
  values: {
    workspaceId: string;
    ownerType: ConnectionOwner;
    ownerId: string;
    provider: string;
    kind: ConnectionKind;
    ciphertext: Uint8Array;
    scopes: string[];
    expiresAt: Date | null;
    metadata: ConnectionMetadata;
  },
): Promise<Connection> {
  const [row] = await db.insert(connections).values(values).returning();
  if (!row) throw new Error("insert connections returned no row");
  return row;
}

/** Everything the person may use here: the workspace's shared connections plus their own. */
export function listConnections(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<Connection[]> {
  return db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, workspaceId),
        or(
          eq(connections.ownerType, "workspace"),
          and(eq(connections.ownerType, "user"), eq(connections.ownerId, userId)),
        ),
      ),
    )
    .orderBy(asc(connections.provider), asc(connections.createdAt));
}

/**
 * Every connection in a workspace, whoever's it is: for giving out names that no two a caller can
 * have together share. The workspace's own come first, because a bot has no others and knows its
 * tools by the name; the oldest first among each. Nobody is shown this list.
 */
export function allConnections(db: Db, workspaceId: string): Promise<Connection[]> {
  return db
    .select()
    .from(connections)
    .where(eq(connections.workspaceId, workspaceId))
    .orderBy(
      desc(eq(connections.ownerType, "workspace")),
      asc(connections.createdAt),
      asc(connections.id),
    );
}

/** What somebody connected as themselves in a workspace. */
export function personalConnections(
  db: Db,
  workspaceId: string,
  ownerId: string,
): Promise<Connection[]> {
  return db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, workspaceId),
        eq(connections.ownerType, "user"),
        eq(connections.ownerId, ownerId),
      ),
    );
}

/** People's own connections in workspaces they are not in any more. */
export function leaversConnections(db: Db): Promise<Connection[]> {
  const member = db
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        eq(memberships.workspaceId, connections.workspaceId),
        eq(memberships.userId, connections.ownerId),
      ),
    );
  return db
    .select()
    .from(connections)
    .where(and(eq(connections.ownerType, "user"), notExists(member)));
}

/**
 * Whether another sign-in to the same account is kept, in any workspace: it hangs on the same
 * permission at the provider. One whose account nobody knows may be to the same, so it counts.
 */
export async function hasSiblingSignIn(db: Db, row: Connection): Promise<boolean> {
  const account = row.metadata.account;
  const [other] = await db
    .select({ id: connections.id })
    .from(connections)
    .where(
      and(
        eq(connections.kind, "oauth2"),
        eq(connections.provider, row.provider),
        ne(connections.id, row.id),
        account
          ? sql`coalesce(${connections.metadata} ->> 'account', ${account}) = ${account}`
          : undefined,
      ),
    )
    .limit(1);
  return other !== undefined;
}

/** Gives a connection its MCP server's name, unless it already has one. */
export async function nameConnectionServer(db: Db, id: string, name: string): Promise<void> {
  const named: ConnectionMetadata = { serverName: name };
  await db
    .update(connections)
    .set({ metadata: sql`${connections.metadata} || ${sql.param(named, connections.metadata)}` })
    .where(and(eq(connections.id, id), sql`${connections.metadata} ->> 'serverName' is null`));
}

export async function getConnection(db: Db, id: string): Promise<Connection | null> {
  const [row] = await db.select().from(connections).where(eq(connections.id, id)).limit(1);
  return row ?? null;
}

/**
 * What the last use of it said, and the account it speaks as when that is known now. A provider that
 * could not be reached takes nothing back: one that had refused has still refused. Answers whether the
 * state is another than it was, which of several calls that fail at once only the first is told.
 */
export async function setConnectionStatus(
  db: Db,
  id: string,
  status: ConnectionStatus,
  account?: string,
): Promise<boolean> {
  const known: ConnectionMetadata = account ? { account } : {};
  const rows = await db
    .update(connections)
    .set({
      status,
      metadata: sql`${connections.metadata} || ${sql.param(known, connections.metadata)}`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(connections.id, id),
        status === "unreachable" ? eq(connections.status, "active") : undefined,
        account ? undefined : ne(connections.status, status),
      ),
    )
    .returning({ id: connections.id });
  return rows.length > 0;
}

/** After a refresh: a new secret, a new expiry, and the moment it happened. */
export async function updateConnectionSecret(
  db: Db,
  id: string,
  values: { ciphertext: Uint8Array; expiresAt: Date | null; scopes?: string[] },
): Promise<void> {
  await db
    .update(connections)
    .set({
      ciphertext: values.ciphertext,
      expiresAt: values.expiresAt,
      ...(values.scopes ? { scopes: values.scopes } : {}),
      status: "active",
      lastRefreshedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(connections.id, id));
}

export async function deleteConnection(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .delete(connections)
    .where(eq(connections.id, id))
    .returning({ id: connections.id });
  return rows.length > 0;
}

export function listGrants(db: Db, connectionId: string): Promise<ConnectionGrant[]> {
  return db
    .select()
    .from(connectionGrants)
    .where(eq(connectionGrants.connectionId, connectionId))
    .orderBy(asc(connectionGrants.createdAt));
}

/** The one grant a subject has on a connection, when it has one. */
export async function findGrant(
  db: Db,
  connectionId: string,
  subjectType: GrantSubject,
  subjectId: string,
): Promise<ConnectionGrant | null> {
  const [row] = await db
    .select()
    .from(connectionGrants)
    .where(
      and(
        eq(connectionGrants.connectionId, connectionId),
        eq(connectionGrants.subjectType, subjectType),
        eq(connectionGrants.subjectId, subjectId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** What a session was granted, which is over when it is. */
export async function deleteSessionGrants(db: Db, sessionId: string): Promise<void> {
  await db
    .delete(connectionGrants)
    .where(
      and(eq(connectionGrants.subjectType, "session"), eq(connectionGrants.subjectId, sessionId)),
    );
}

/** The grants of sessions that have ended, or are no longer there at all. */
export async function deleteEndedSessionGrants(db: Db): Promise<number> {
  const open = db
    .select({ id: codingSessions.id })
    .from(codingSessions)
    .where(
      and(eq(codingSessions.id, connectionGrants.subjectId), ne(codingSessions.status, "ended")),
    );
  const rows = await db
    .delete(connectionGrants)
    .where(and(eq(connectionGrants.subjectType, "session"), notExists(open)))
    .returning({ id: connectionGrants.id });
  return rows.length;
}

export async function upsertGrant(
  db: Db,
  values: {
    connectionId: string;
    subjectType: GrantSubject;
    subjectId: string;
    allowedTools: string[] | null;
    requiresPermission: string[] | null;
    channels: string[] | null;
    obo: boolean;
    grantedBy: string;
  },
): Promise<ConnectionGrant> {
  const [row] = await db
    .insert(connectionGrants)
    .values(values)
    .onConflictDoUpdate({
      target: [
        connectionGrants.connectionId,
        connectionGrants.subjectType,
        connectionGrants.subjectId,
      ],
      set: {
        allowedTools: values.allowedTools,
        requiresPermission: values.requiresPermission,
        channels: values.channels,
        obo: values.obo,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("upsert connection_grants returned no row");
  return row;
}

/** Scoped to the connection (spec §9.1): a grant id from elsewhere deletes nothing here. */
export async function deleteGrant(db: Db, connectionId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(connectionGrants)
    .where(and(eq(connectionGrants.connectionId, connectionId), eq(connectionGrants.id, id)))
    .returning({ id: connectionGrants.id });
  return rows.length > 0;
}

/** The app registered for this provider: the workspace's own, else the instance-wide one. */
export async function findOauthClient(
  db: Db,
  workspaceId: string,
  provider: string,
): Promise<OauthClient | null> {
  const rows = await db
    .select()
    .from(oauthClients)
    .where(
      and(
        eq(oauthClients.provider, provider),
        or(eq(oauthClients.workspaceId, workspaceId), isNull(oauthClients.workspaceId)),
      ),
    );
  // A workspace's own app wins over the instance's.
  return rows.find((row) => row.workspaceId === workspaceId) ?? rows[0] ?? null;
}

export async function upsertOauthClient(
  db: Db,
  values: {
    workspaceId: string | null;
    provider: string;
    clientId: string;
    ciphertextSecret: Uint8Array | null;
    redirectUri: string;
  },
): Promise<OauthClient> {
  const [row] = await db
    .insert(oauthClients)
    .values(values)
    .onConflictDoUpdate({
      target: [oauthClients.workspaceId, oauthClients.provider],
      set: {
        clientId: values.clientId,
        ciphertextSecret: values.ciphertextSecret,
        redirectUri: values.redirectUri,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("upsert oauth_clients returned no row");
  return row;
}

/** Forgets the workspace's own app for a provider. The instance's, if there is one, is not its. */
export async function deleteOauthClient(
  db: Db,
  workspaceId: string,
  provider: string,
): Promise<boolean> {
  const rows = await db
    .delete(oauthClients)
    .where(and(eq(oauthClients.workspaceId, workspaceId), eq(oauthClients.provider, provider)))
    .returning({ id: oauthClients.id });
  return rows.length > 0;
}

export function listOauthClients(db: Db, workspaceId: string): Promise<OauthClient[]> {
  return db
    .select()
    .from(oauthClients)
    .where(or(eq(oauthClients.workspaceId, workspaceId), isNull(oauthClients.workspaceId)))
    .orderBy(asc(oauthClients.provider));
}

/**
 * What a bot's spec may mean: every connection of the workspace, and people's own that one of them
 * lent to this bot. Whether it may use one is the grant's to say, each time (`mayUse`).
 */
export function connectionsForBot(
  db: Db,
  workspaceId: string,
  botId: string,
): Promise<Connection[]> {
  const lent = db
    .select({ id: connectionGrants.id })
    .from(connectionGrants)
    .where(
      and(
        eq(connectionGrants.connectionId, connections.id),
        eq(connectionGrants.subjectType, "bot"),
        eq(connectionGrants.subjectId, botId),
      ),
    );
  return db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, workspaceId),
        or(eq(connections.ownerType, "workspace"), exists(lent)),
      ),
    )
    .orderBy(
      desc(eq(connections.ownerType, "workspace")),
      asc(connections.provider),
      asc(connections.createdAt),
    );
}

/** When this connection's token was last swapped for a new one (task 3.11). */
export async function markRefreshed(db: Db, id: string): Promise<void> {
  await db
    .update(connections)
    .set({ lastRefreshedAt: new Date(), updatedAt: new Date() })
    .where(eq(connections.id, id));
}
