/**
 * The database panel (spec §5.5 "Supabase … schema/table browser in the panel, SQL with permission
 * prompt for writes"; task 2.15), read-only by default.
 *
 * Nothing here speaks any vendor's REST API. A provider that has a database has an MCP server with
 * tools for it, and Perch already proxies those with the connection's own token, an allow-list and
 * an audit line (task 1.17). So the panel is the MCP gateway with two tool names read off the
 * manifest — which means the next provider whose MCP server can list tables needs a YAML file, not
 * a release.
 *
 * Read-only is enforced here rather than trusted upstream: a statement that is not plainly a read
 * is refused before the gateway is touched (`read-only-sql.ts`), because "the server is in read-only
 * mode" is a promise somebody else made. A provider that offers that mode is asked for it too: it
 * sees what no reading of the statement can, such as what a view or an operator calls (ADR-0200).
 */
import type { DbManifest, Manifest } from "@perch/connect";
import type { Connection } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { ConnectionsService } from "./connections.ts";
import type { McpGateway } from "./mcp.ts";
import { sqlRefusal } from "./read-only-sql.ts";

export type Column = { name: string; type: string; nullable: boolean };
export type Table = { schema: string; name: string; rows: number | null; columns: Column[] };
export type QueryResult = { columns: string[]; rows: Record<string, unknown>[] };

export type DbBrowserDeps = { connections: ConnectionsService; gateway: McpGateway };

/** What the panel can do with this connection, or why it cannot. */
export function dbOf(manifest: Manifest): DbManifest {
  if (!manifest.db) {
    throw PerchError.validation(`${manifest.name} has no database Perch can browse`, {
      provider: manifest.id,
    });
  }
  return manifest.db;
}

/** The text blocks of an answer, in order. */
function textsOf(result: unknown): string[] {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((piece: unknown) => {
    const block = piece as { type?: unknown; text?: unknown } | null;
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * A list in what a server answered: bare, under `key`, or in the note some put around it for a model
 * that reads it (Supabase: `<untrusted-data-…>`, under `result`). Null when there is none, which is not
 * an empty one.
 */
function listIn(value: unknown, key: string): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    // Blanks before the end stay in: looking for them would go over every run of them in every row.
    const marked = /<(untrusted-data-[\w-]+)>\s*([[{][\s\S]*?)<\/\1>/.exec(value)?.[2];
    return marked === undefined ? null : listIn(parsed(marked), key);
  }
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  return Array.isArray(row[key]) ? row[key] : listIn(row.result ?? null, key);
}

/** The most of a server's own words that an error passes on. */
const SAID = 500;

/**
 * The list a tool was asked for. A server says that a tool failed inside an answer that is otherwise
 * fine (`isError`), and an answer can be words where data was due; to somebody at the panel neither may
 * look like a table with nothing in it.
 */
function listOf(result: unknown, key: string, from: string): unknown[] {
  const answer = result as { isError?: unknown; structuredContent?: unknown } | null;
  const texts = textsOf(result);
  if (answer?.isError !== true) {
    for (const value of [answer?.structuredContent, ...texts.map((text) => parsed(text) ?? text)]) {
      const list = listIn(value, key);
      if (list) return list;
    }
  }
  const error = texts.map(
    (text) => (parsed(text) as { error?: { message?: unknown } } | null)?.error?.message,
  );
  const said = String(error.find((one) => typeof one === "string") ?? texts.join(" ")).trim();
  throw new PerchError(
    "upstream_failed",
    said
      ? `${from}: ${said.slice(0, SAID)}`
      : `${from} answered with nothing Perch can read as ${key}`,
    undefined,
    502,
  );
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** The shapes an MCP server lists tables in, narrowed to the one the panel draws. */
export function readTables(value: unknown): Table[] {
  const list = listIn(value, "tables") ?? [];
  return list.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as Record<string, unknown>;
    const name = str(row.name ?? row.table_name);
    if (!name) return [];
    const rows = row.rows ?? row.live_rows_estimate ?? row.row_count;
    const columns = Array.isArray(row.columns) ? row.columns : [];
    return [
      {
        schema: str(row.schema ?? row.table_schema, "public"),
        name,
        rows: typeof rows === "number" ? rows : null,
        columns: columns.flatMap((one) => {
          if (typeof one !== "object" || one === null) return [];
          const column = one as Record<string, unknown>;
          const columnName = str(column.name ?? column.column_name);
          if (!columnName) return [];
          return [
            {
              name: columnName,
              type: str(column.format ?? column.data_type ?? column.type, "unknown"),
              nullable: column.is_nullable === true || column.is_nullable === "YES",
            },
          ];
        }),
      },
    ];
  });
}

/** A result set as rows of named values, whichever way the server shaped it. */
export function readRows(value: unknown): QueryResult {
  const list = listIn(value, "rows") ?? [];
  const rows = list.flatMap((entry) =>
    typeof entry === "object" && entry !== null ? [entry as Record<string, unknown>] : [],
  );
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  }
  return { columns, rows };
}

export class DbBrowser {
  constructor(private readonly deps: DbBrowserDeps) {}

  /** Every table the connection may see, with its columns. */
  async tables(input: {
    connection: Connection;
    userId: string;
    schemas?: string[] | undefined;
    by: ActorContext;
  }): Promise<Table[]> {
    const manifest = this.deps.connections.manifest(input.connection.provider);
    const db = dbOf(manifest);
    const schemas = input.schemas?.length ? input.schemas : db.schemas;
    const result = await this.deps.gateway.call({
      connection: input.connection,
      // The panel's own calls are not a session's: the allow-list is this manifest's two tools.
      allowList: [db.tables_tool, db.query_tool],
      tool: db.tables_tool,
      args: { [db.schemas_arg]: schemas },
      params: db.read_only_params,
      by: input.by,
      callerId: input.userId,
    });
    return readTables(listOf(result, "tables", manifest.name));
  }

  /** One read. A statement that writes never reaches the provider. */
  async query(input: {
    connection: Connection;
    userId: string;
    sql: string;
    by: ActorContext;
  }): Promise<QueryResult> {
    const manifest = this.deps.connections.manifest(input.connection.provider);
    const db = dbOf(manifest);
    const refusal = sqlRefusal(input.sql);
    if (refusal) {
      throw new PerchError("policy_violation", refusal.message, {
        rule: "db.read_only",
        ...(refusal.function ? { function: refusal.function } : {}),
      });
    }
    const result = await this.deps.gateway.call({
      connection: input.connection,
      allowList: [db.tables_tool, db.query_tool],
      tool: db.query_tool,
      args: { [db.query_arg]: input.sql },
      params: db.read_only_params,
      by: input.by,
      callerId: input.userId,
    });
    return readRows(listOf(result, "rows", manifest.name));
  }
}
