/**
 * Connector manifests (spec §3.5, §5.5; task 1.16). A manifest is what Perch needs to reach one
 * service: how it authenticates, where its API lives, which scopes to ask for, and — later — its
 * MCP URL and webhook signature scheme. Everything Perch knows about a provider comes from here,
 * so adding one is a YAML file rather than a release.
 */
import { parse } from "yaml";
import { z } from "zod";

/**
 * The lanes of §3.5, narrowed to what a manifest can describe. `token` is the paste lane and is
 * always available whatever else a manifest says; `oauth2` drives an authorization-code flow;
 * `github_app` mints an installation token per use.
 */
export const AUTH_KINDS = ["token", "oauth2", "github_app", "mcp_oauth"] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];

const oauthSchema = z
  .object({
    authorize_url: z.url(),
    token_url: z.url(),
    /** What Perch asks for when nothing else says otherwise. */
    scopes: z.array(z.string()).default([]),
    /** How scopes are joined in the request; GitHub wants a comma, most want a space. */
    scope_separator: z.string().default(" "),
    /**
     * Whether the provider is known to issue refresh tokens. For whoever reads the file: one that
     * is sent is kept and used whatever this says, since the same provider may issue them to one
     * kind of app and not to another (GitHub does).
     */
    refresh: z.boolean().default(false),
    /**
     * Query parameters this provider's authorize URL needs beyond the standard ones: Google wants
     * `access_type=offline` before it will ever issue a refresh token, and Atlassian wants the
     * `audience` the token is for (task 3.25).
     */
    authorize_params: z.record(z.string(), z.string()).default({}),
  })
  .strict();

/**
 * What the database panel needs from a provider that has one (spec §5.5; task 2.15). The panel is
 * the MCP gateway with these tool names, so a provider whose MCP server can list tables and run a
 * query needs a manifest and no code.
 */
const dbSchema = z
  .object({
    /** The tool that lists tables, and the argument it takes the schemas in. */
    tables_tool: z.string().min(1),
    schemas_arg: z.string().min(1).default("schemas"),
    /** The schemas to ask about when nobody says otherwise. */
    schemas: z.array(z.string()).default(["public"]),
    /** The tool that runs one statement, and the argument it takes it in. */
    query_tool: z.string().min(1),
    query_arg: z.string().min(1).default("query"),
    /**
     * Query parameters that put the MCP server in a read-only mode of its own, added to its URL for
     * the panel's calls only. A second layer: the panel refuses what does not read before it asks
     * (ADR-0200).
     */
    read_only_params: z.record(z.string(), z.string()).default({}),
  })
  .strict();

export type DbManifest = z.infer<typeof dbSchema>;

/**
 * How one provider signs what it sends (spec §3.5 "inbound webhooks at /hooks/:provider/:id with
 * signature verification"; task 3.4). Three shapes cover every provider Perch ships:
 *
 * - GitHub: `X-Hub-Signature-256: sha256=<hex>` over the raw body;
 * - Vercel: `x-vercel-signature: <hex>` over the raw body, no prefix, with SHA-1;
 * - Clerk (Svix): `svix-signature: v1,<base64>` over `<id>.<timestamp>.<body>`, with the id and
 *   the timestamp in their own headers and a tolerance either side of now.
 *
 * Writing them down here rather than in code is what keeps a connector a file (ADR-0119).
 *
 * Three more schemes arrived with the rest of the seed list (task 3.25, ADR-0143): `ed25519` for
 * Discord, `shared_secret` for the providers that send the secret itself in a header, and
 * `jws_hs256` for Netlify's signed JWT.
 */
/**
 * The signature schemes a manifest can name. `hmac_sha256` is the common one, and `hmac_sha1` the same
 * with the older hash, which is Vercel's; `ed25519` is Discord's, where the key belongs to the provider rather than to Perch; `shared_secret` is the
 * providers who simply send the secret back in a header (Cloudflare's `cf-webhook-auth`, Google's
 * `X-Goog-Channel-Token`), which proves who sent it and says nothing about the body; `jws_hs256` is
 * Netlify's signed JWT carrying the body's SHA-256.
 */
export const SIGNATURE_KINDS = [
  "hmac_sha256",
  "hmac_sha1",
  "ed25519",
  "shared_secret",
  "jws_hs256",
  "none",
] as const;
export type SignatureKind = (typeof SIGNATURE_KINDS)[number];

/** A dotted path into the body, or several of them, best first. */
const bodyPath = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional();

const webhookSchema = z
  .object({
    /**
     * Who makes the secret. `perch` generates one to paste into the provider's own field; `provider`
     * is one that shows a signing secret of its own and has no such field, so it is pasted into Perch
     * (ADR-0221). An `ed25519` key is always the provider's.
     */
    secret_from: z.enum(["perch", "provider"]).default("perch"),
    /** What the provider calls that secret and where it shows it, for whoever has to find it. */
    secret_hint: z.string().max(200).optional(),
    /**
     * How the secret's text becomes the HMAC key. Most sign with the text itself, a `whsec_` in front
     * of it included; Svix's is base64 behind that prefix.
     */
    secret_encoding: z.enum(["text", "base64"]).default("text"),
    /** What stands in front of a base64 secret and is not part of it. */
    secret_prefix: z.string().default(""),
    /** The header carrying the signature. */
    header: z.string().min(1).default("x-hub-signature-256"),
    /** What the signature is prefixed with, when it is. `sha256=` for GitHub, `v1,` for Svix. */
    prefix: z.string().default(""),
    encoding: z.enum(["hex", "base64"]).default("hex"),
    /**
     * What is signed. `{body}` is the raw body; `{id}` and `{timestamp}` are the headers below.
     * A provider that signs the body alone leaves this as it is.
     */
    signed: z.string().default("{body}"),
    /**
     * The header carrying the delivery's own id, which is how a replay is spotted. Absent when the
     * provider does not put one in a header; `id_path` then says where in the body it is.
     */
    id_header: z.string().optional(),
    /** The header naming what happened, which is what a card is titled with. */
    event_header: z.string().optional(),
    /**
     * Where the same two are in the body, for a provider that names them there: Stripe's `id` and
     * `type`, Slack's `event_id` and `event.type`. Read once the delivery has been verified, and only
     * for what no header said.
     */
    id_path: bodyPath,
    event_path: bodyPath,
    /**
     * A delivery that asks for a value back before the provider sends anything else: the event it is
     * called and where the value is. Slack's `url_verification` and its `challenge`.
     */
    challenge: z
      .object({ event: z.string().min(1), path: z.string().min(1) })
      .strict()
      .optional(),
    /**
     * The header carrying the time it was signed, when the scheme signs one. Some providers put it
     * in the signature header itself as a list — Stripe sends `t=<ts>,v1=<hex>` — and then this
     * names that same header and `timestamp_prefix` says which entry is the time (task 3.11).
     */
    timestamp_header: z.string().optional(),
    /** The entry prefix the timestamp is behind, when the header carries a list. `t=` for Stripe. */
    timestamp_prefix: z.string().optional(),
    /** How far out that timestamp may be, in seconds. */
    tolerance_s: z.number().int().min(1).max(3_600).default(300),
  })
  .strict()
  .prefault({});

export type WebhookScheme = z.infer<typeof webhookSchema>;

const manifestSchema = z
  .object({
    /** The id used in routes, connections.provider, and the connectors index. */
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/, "an id is lowercase letters, digits, and dashes"),
    name: z.string().min(1).max(120),
    /** One line for the Connections card. */
    summary: z.string().max(300).optional(),
    docs_url: z.url().optional(),
    /** Every lane this provider supports, best first; `token` is appended if it is missing. */
    auth: z.array(z.enum(AUTH_KINDS)).min(1),
    /** Where the REST API lives; a connection may override it for a self-hosted host. */
    api_base: z.url(),
    /**
     * Where this provider's repositories are cloned from, as `host` or `host:port`, for a provider
     * that has any: a connection's token is handed to git for these hosts, over https, and for no
     * others. A connection with an `api_base` of its own is for that host instead (ADR-0200).
     */
    git_hosts: z
      .array(
        z
          .string()
          .regex(
            /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/,
            "a git host is a lowercase host name, with a port when it needs one, and nothing else",
          ),
      )
      .default([]),
    /** What a pasted token should look like, so an obvious paste error is caught before a call. */
    token_prefix: z.array(z.string()).default([]),
    /**
     * The call that proves a connection works, relative to api_base. Left out when the provider has
     * none, and then nothing is called: its front page would say nothing about a token.
     */
    test_path: z.string().optional(),
    /**
     * The field of the test call's answer that has to be `true`, for a provider that says no with a
     * 200: Slack answers `{"ok": false, "error": "invalid_auth"}`.
     */
    ok_field: z.string().optional(),
    /**
     * How a pasted token goes on the request (task 3.11). Most providers want `Authorization:
     * Bearer <token>`; some — Linear, Notion's older tokens — want the token by itself, and Discord
     * wants a bot's behind `Bot`. A token somebody signed in for is a bearer (RFC 6750) whatever
     * this says.
     */
    token_scheme: z.enum(["bearer", "raw", "bot"]).default("bearer"),
    /**
     * The header the token rides in. `authorization` for almost everybody; HeyGen wants its key in
     * `X-Api-Key` and nothing else (task 3.25).
     */
    token_header: z.string().min(1).default("authorization"),
    /**
     * Headers the provider needs beyond the token, on the test call and on every REST call Perch
     * makes for it. Notion refuses a request without `Notion-Version` (task 3.11).
     */
    headers: z.record(z.string(), z.string()).default({}),
    /**
     * Where the account name is in the test call's answer, so a card can show who it speaks as. A
     * dotted path, because a provider that wraps its answer — Cloudflare's `result`, X's `data` —
     * still has a name in there somewhere (task 3.25).
     */
    account_field: z.string().optional(),
    oauth: oauthSchema.optional(),
    /** The Streamable HTTP MCP server this provider exposes, when it has one (task 1.17). */
    mcp_url: z.url().optional(),
    /**
     * How the token goes to that server. Its own fields, because MCP has a rule of its own
     * (`Authorization: Bearer`) that providers follow whose REST API wants the key some other way.
     */
    mcp_token_scheme: z.enum(["bearer", "raw"]).default("bearer"),
    mcp_token_header: z.string().min(1).default("authorization"),
    /** How to browse this provider's database, when it has one (task 2.15). */
    db: dbSchema.optional(),
    /** How inbound webhooks are signed, when this provider sends them (task 3.4, task 3.25). */
    webhook_signature: z.enum(SIGNATURE_KINDS).default("none"),
    /** Where the signature and the delivery's own identity are, in this provider's headers. */
    webhook: webhookSchema,
  })
  .strict();

export type Manifest = Omit<z.infer<typeof manifestSchema>, "auth"> & { auth: AuthKind[] };

export class ManifestError extends Error {
  constructor(
    message: string,
    readonly issues?: string[],
  ) {
    super(message);
    this.name = "ManifestError";
  }
}

/** Reads one manifest.yaml. A manifest that does not parse is an error, never a partial provider. */
export function parseManifest(source: string): Manifest {
  let raw: unknown;
  try {
    raw = parse(source);
  } catch (error) {
    throw new ManifestError(`manifest is not YAML: ${(error as Error).message}`);
  }
  const result = manifestSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ManifestError(`manifest is not valid: ${issues.join("; ")}`, issues);
  }
  const data = result.data;
  if (data.db && !data.mcp_url) {
    throw new ManifestError("a manifest with a db block needs the MCP server it browses through", [
      "mcp_url: required when db is set",
    ]);
  }
  // Ed25519 signatures are 64 bytes of hex on every provider that sends them; the verifier reads
  // them that way, so a manifest that says otherwise would be quietly unverifiable (task 3.25).
  if (data.webhook_signature === "ed25519" && data.webhook.encoding !== "hex") {
    throw new ManifestError("an ed25519 signature is hex", [
      "webhook.encoding: must be hex when webhook_signature is ed25519",
    ]);
  }
  // Nobody else can hold the private half, so this one is never Perch's to make.
  if (data.webhook_signature === "ed25519") data.webhook.secret_from = "provider";
  if (data.auth.includes("oauth2") && !data.oauth) {
    throw new ManifestError("a manifest with the oauth2 lane needs an oauth block", [
      "oauth: required when auth includes oauth2",
    ]);
  }
  // The paste lane is always available (§3.5), so a manifest that forgot it still has it.
  const auth: AuthKind[] = data.auth.includes("token") ? data.auth : [...data.auth, "token"];
  return { ...data, auth };
}

/** The lanes to try, in the order §3.5 gives them: the strongest identity first, paste last. */
export function lanesOf(manifest: Manifest): AuthKind[] {
  // The order the Connections card offers them in: the most specific lane a provider has first,
  // and the paste lane last, because it always works and is never the best answer (spec §3.5).
  const order: AuthKind[] = ["github_app", "mcp_oauth", "oauth2", "token"];
  return order.filter((lane) => manifest.auth.includes(lane));
}

/** Where a call to this connection goes: the connection's own host, else the manifest's. */
export function apiBaseOf(manifest: Manifest, override?: string | null): string {
  return (override?.trim() || manifest.api_base).replace(/\/+$/, "");
}

/**
 * The origins (`https://github.com`) git may be given this connection's token for (ADR-0200); none
 * for a provider that hosts no repositories. `override` is a member's own `api_base`, when there is
 * one: a self-hosted forge serves its API and its repositories from one host, except that the API
 * may be on `api.` in front of it, as GitHub's own is for an enterprise with data residency.
 * Whoever answers for a host answers for the names below it, so that adds nobody to trust.
 */
export function gitOriginsOf(
  manifest: Pick<Manifest, "git_hosts">,
  override?: string | null,
): string[] {
  if (manifest.git_hosts.length === 0) return [];
  if (!override) return manifest.git_hosts.map((host) => `https://${host}`);
  let base: URL;
  try {
    base = new URL(override);
  } catch {
    return [];
  }
  const own = `${base.protocol}//${base.host}`;
  return base.hostname.startsWith("api.")
    ? [own, `${base.protocol}//${base.host.slice("api.".length)}`]
    : [own];
}

/**
 * The MCP server this connection is proxied to (task 1.17), or null when there is none. A
 * self-hosted host runs its own, so a connection may override the manifest's — the same escape
 * hatch `api_base` is, and needed for the same reason: an enterprise install is not the public one.
 */
export function mcpUrlOf(manifest: Manifest, override?: string | null): string | null {
  return override?.trim() || manifest.mcp_url || null;
}

/**
 * The headers a REST call to this provider carries the token in (task 3.25). One place, because the
 * test call and the REST helpers must put it in the same header the same way — and because a token
 * that ends up in a second header is a token in a second log.
 *
 * A token from a sign-in goes behind `Bearer` in `Authorization`, which is what OAuth says of it;
 * one that rides in a header of the provider's own rides there either way.
 */
export function tokenHeaders(
  manifest: Pick<Manifest, "token_scheme" | "token_header" | "headers">,
  token: string,
  how: "pasted" | "signed_in" = "pasted",
): Record<string, string> {
  const header = manifest.token_header.toLowerCase();
  const scheme =
    how === "signed_in" && header === "authorization" ? "bearer" : manifest.token_scheme;
  const value = { bearer: `Bearer ${token}`, bot: `Bot ${token}`, raw: token }[scheme];
  return { [header]: value, ...manifest.headers };
}

/**
 * Whether a header can carry this at all: visible ASCII and nothing else. A token copied off a page
 * can bring a line break or a character of no width with it, and a request made with one fails with
 * an error that quotes the whole header (AGENTS.md §1.6), so it is asked before there is a request.
 */
export function sendable(token: string): boolean {
  return /^[\x21-\x7e]+$/.test(token);
}

/** The same for the provider's MCP server, which takes it as a bearer unless the manifest says not. */
export function mcpTokenHeaders(
  manifest: Pick<Manifest, "mcp_token_scheme" | "mcp_token_header" | "headers">,
  token: string,
): Record<string, string> {
  return tokenHeaders(
    {
      token_scheme: manifest.mcp_token_scheme,
      token_header: manifest.mcp_token_header,
      headers: manifest.headers,
    },
    token,
  );
}

/**
 * Who the test call says this connection speaks as. `account_field` is a dotted path, so a provider
 * that wraps its answer is read the same way as one that does not (task 3.25).
 */
export function accountFrom(
  manifest: Pick<Manifest, "account_field">,
  body: unknown,
): string | null {
  const path = manifest.account_field;
  if (!path) return null;
  let at: unknown = body;
  for (const step of path.split(".")) {
    if (at === null || typeof at !== "object") return null;
    at = (at as Record<string, unknown>)[step];
  }
  return typeof at === "string" ? at : null;
}

/**
 * Whether the secret that checks a delivery is the provider's rather than one Perch generates, so that
 * making an endpoint means pasting it in rather than pasting one out (task 3.25, ADR-0221).
 */
export function secretIsTheProviders(manifest: Pick<Manifest, "webhook">): boolean {
  return manifest.webhook.secret_from === "provider";
}
