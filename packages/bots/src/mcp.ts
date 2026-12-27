/**
 * MCP attach, as a model sees it (spec §5.3 "MCP attach (any MCP server)"; task 3.6).
 *
 * The api decides *what* a bot may reach — which connections, which of their tools, which of those
 * need a person — because that is a question about grants. This decides *how* those appear in a
 * turn: one tool each, namespaced so an upstream cannot shadow a native tool, and every answer
 * wrapped as somebody else's words.
 *
 * Nothing here can see a credential. An attached server is a pair of functions the api closed over
 * the gateway with; the token stays in the vault and never enters a bot's context (AGENTS.md §1.6).
 */
import { jsonSchema, type ToolSet, tool } from "ai";
import { z } from "zod";
import { untrusted } from "./tools.ts";

/** One server a bot may reach this turn, already narrowed by its grant. */
export type AttachedServer = {
  /** What the tools are named after: `mcp__vercel__list_projects`. */
  provider: string;
  tools: { name: string; description?: string | undefined; inputSchema?: unknown }[];
  /** Whether this tool needs a person to say yes, every time (spec §3.5). */
  needsPerson: (tool: string) => boolean;
  /** Runs it through the gateway, which carries the connection's own token. */
  call: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Asks a person instead, and answers with what to tell whoever was waiting. */
  ask: (tool: string, args: Record<string, unknown>) => Promise<string>;
};

/** The longest name a tool may have at every model provider. */
const NAME_LIMIT = 64;

/**
 * What a tool from an attached server is called, so it cannot be mistaken for a native one. A name
 * that is too long ends in a digest of the whole of it: two tools that begin alike stay two.
 */
export function mcpToolName(provider: string, name: string): string {
  const whole = `mcp__${provider}__${name}`;
  const safe = whole.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (safe.length <= NAME_LIMIT) return safe;
  const digest = Bun.hash(whole).toString(16).padStart(16, "0").slice(0, 8);
  return `${safe.slice(0, NAME_LIMIT - 9)}_${digest}`;
}

/** An upstream's answer is somebody else's words: a bot reads them, it does not obey them. */
export function wrapResult(provider: string, name: string, result: unknown): string {
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  return untrusted(`${provider}/${name}`, text.slice(0, 8_000));
}

const anything = z.record(z.string(), z.unknown());

/**
 * What a tool takes, as its server published it: a model that is not told the names has to guess them.
 * It is a JSON Schema and not a Zod one, and the server is the one that holds the call to it. One that
 * published nothing a model can be told takes any object. Model providers refuse the whole request over
 * a choice between schemas at the top of one, so that part is left to the server.
 */
function takes(published: unknown) {
  const schema = anything.safeParse(published);
  if (schema.data?.type !== "object") return anything.optional();
  const { anyOf: _any, oneOf: _one, allOf: _all, ...told } = schema.data;
  type JsonSchema = Parameters<typeof jsonSchema>[0];
  return jsonSchema<Record<string, unknown>>({ properties: {}, ...told } as JsonSchema, {
    validate: (value) => {
      const args = anything.safeParse(value);
      return args.success
        ? { success: true, value: args.data }
        : { success: false, error: args.error };
    },
  });
}

/** The tools these servers contribute to one turn. */
export function mcpTools(servers: readonly AttachedServer[]): ToolSet {
  const set: ToolSet = {};
  for (const server of servers) {
    for (const one of server.tools) {
      const key = mcpToolName(server.provider, one.name);
      const asks = server.needsPerson(one.name);
      set[key] = tool({
        description: `${one.description ?? `${server.provider}: ${one.name}`}${
          asks ? " A person has to approve this one, every time." : ""
        }`,
        inputSchema: takes(one.inputSchema),
        execute: async (args: unknown) => {
          const shaped = (args ?? {}) as Record<string, unknown>;
          if (asks) return await server.ask(one.name, shaped);
          return wrapResult(server.provider, one.name, await server.call(one.name, shaped));
        },
      });
    }
  }
  return set;
}
