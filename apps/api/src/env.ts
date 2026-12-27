/**
 * Environment (spec §8): every PERCH_* variable with its default, validated with Zod at the boundary.
 * Laptop mode is inferred from a pglite:// DATABASE_URL; team mode requires PERCH_PUBLIC_URL and
 * PERCH_MASTER_KEY.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { generateMasterKey, parseMasterKey } from "@perch/vault";
import { z } from "zod";

const onOff = z
  .enum(["on", "off", "true", "false", "1", "0"])
  .transform((v) => v === "on" || v === "true" || v === "1");

const rawEnvSchema = z.object({
  PERCH_PUBLIC_URL: z.url().optional(),
  PERCH_PREVIEW_DOMAIN: z.string().min(1).optional(),
  /**
   * Where path-mode previews run (ADR-0197): the port of the listener that serves them and nothing
   * else (7373), and the origin browsers reach it at. Laptop mode works the origin out from the
   * public URL; a team instance names it, and without it (or a preview domain) serves no preview.
   */
  PERCH_PREVIEW_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  PERCH_PREVIEW_URL: z.url().optional(),
  /**
   * The command a runner spawns to give an agent eyes on a preview (spec §5.6 "@playwright/mcp in
   * the runner attached to sessions when a preview is open"; task 3.21, ADR-0139). Unset means the
   * feature is off: which build of `@playwright/mcp` matches the browser in a given runner image is
   * that operator's decision, not a version Perch pins on their behalf. `npx -y @playwright/mcp` is
   * the usual value; the hosted image sets one.
   */
  PERCH_PLAYWRIGHT_MCP: z.string().min(1).optional(),
  PERCH_MASTER_KEY: z.string().min(1).optional(),
  /** Start although the stored credentials need another key, which is gone for good (ADR-0222). */
  PERCH_MASTER_KEY_LOST: onOff.default(false),
  DATABASE_URL: z.string().min(1).default("pglite://~/.perch/data"),
  PERCH_RUNNER_MODE: z.enum(["docker", "shared", "inprocess"]).optional(),
  PERCH_RUNNER_IMAGE: z.string().min(1).optional(),
  PERCH_RUNNER_LIMITS: z.string().default("cpus=2,memory=4g,pids=512"),
  PERCH_RUNNER_IDLE_MINUTES: z.coerce.number().int().positive().default(30),
  PERCH_RUNNER_API_URL: z.string().url().optional(),
  PERCH_RUNNER_HOMES_VOLUME: z.string().min(1).optional(),
  PERCH_RUNNER_PROJECTS_VOLUME: z.string().min(1).optional(),
  PERCH_RUNNER_NETWORK: z.string().min(1).optional(),
  PERCH_FILES_DIR: z.string().min(1).optional(),
  PERCH_SMTP_URL: z.string().optional(),
  /** The From address on invite and reset mail; `Perch <no-reply@<public host>>` when unset. */
  PERCH_SMTP_FROM: z.string().min(3).optional(),
  /**
   * Addresses (IPs or CIDR ranges) or hostnames of the reverse proxies in front of the api, whose
   * X-Forwarded-For is believed (ADR-0172). Unset: loopback only. The compose file names `caddy`.
   */
  PERCH_TRUSTED_PROXIES: z.string().optional(),
  /**
   * Extra hostnames this instance answers to besides PERCH_PUBLIC_URL's, the preview domain,
   * loopback names and IP literals (ADR-0172: every other Host is refused, against DNS rebinding).
   */
  PERCH_ALLOWED_HOSTS: z.string().optional(),
  PERCH_TELEMETRY: onOff.default(false),
  PERCH_OTLP_ENDPOINT: z.url().optional(),
  PERCH_LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"])
    .default("info"),
  PERCH_LOG_PRETTY: onOff.optional(),
  /** Set by `bun run dev`: this api serves Perch's own Vite dev server, on its port 5173. */
  PERCH_WEB_DEV: onOff.optional(),
  PERCH_SESSION_SECRET: z.string().min(16).optional(),
  PERCH_OIDC_ISSUER: z.url().optional(),
  PERCH_OIDC_CLIENT_ID: z.string().optional(),
  PERCH_OIDC_CLIENT_SECRET: z.string().optional(),
  /**
   * Whether somebody who signs in through the provider joins the account that has their address
   * already (ADR-0224). Only where the provider alone says who has which address; off, the owner of
   * the account connects the two from Settings, Security.
   */
  PERCH_OIDC_LINK_BY_EMAIL: onOff.default(false),
  /**
   * Whether a URL a member supplies (a connection's API base or MCP server, a brain's base URL, a
   * push endpoint) may reach private, loopback and link-local addresses (ADR-0173). On in laptop
   * mode, where the network is the person's own; off in team mode unless the operator says so.
   */
  PERCH_OUTBOUND_ALLOW_PRIVATE: onOff.optional(),
  /** How long a tool of a connection, or of a project's MCP server, may take to answer (ADR-0219). */
  PERCH_TOOL_CALL_MINUTES: z.coerce.number().positive().max(1440).default(10),
  PERCH_DEMO_WORKSPACE: onOff.optional(),
  /** Feature flags to turn on, comma-separated (spec §9.1; the instance setting `flags` wins). */
  PERCH_FLAGS: z.string().optional(),
  /** Where a local Ollama is, when it is not on the default port (task 1.15). */
  PERCH_OLLAMA_URL: z.string().optional(),
  /** Set by the one-container image (ADR-0195), never by hand. */
  PERCH_CONTAINER_IMAGE: z.string().optional(),
  /** Where a bot's web_search goes (task 2.6): a Brave-shaped endpoint, and the key it takes. */
  PERCH_SEARCH_URL: z.string().optional(),
  PERCH_SEARCH_KEY: z.string().optional(),
  PERCH_DATA_DIR: z.string().min(1).optional(),
  /**
   * Backups (task 4.4). A directory turns the nightly backup on; the cron is read in UTC, `KEEP`
   * is how many to keep, and `INCLUDE_KEY` decides whether the vault's master key is written into
   * the backup or only fingerprinted in its manifest.
   */
  PERCH_BACKUP_DIR: z.string().min(1).optional(),
  PERCH_BACKUP_CRON: z.string().min(1).default("0 3 * * *"),
  PERCH_BACKUP_KEEP: z.coerce.number().int().min(1).max(365).default(7),
  PERCH_BACKUP_INCLUDE_KEY: onOff.default(false),
  /**
   * A directory of connector manifests (`<id>/manifest.yaml`) read at boot, on top of the ones
   * this build ships (spec §5.5 "Everything else via manifests"; task 3.11). A provider added
   * here needs no rebuild, and one whose id matches a built-in replaces it.
   */
  PERCH_CONNECTORS_DIR: z.string().min(1).optional(),
  PERCH_COMMIT: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),
});

/**
 * Settings of spec §8 that nothing here reads (ADR-0224). Somebody who sets one is told so at boot,
 * because the files that were meant for a bucket are on this disk and nowhere else.
 */
export const UNUSED_SETTINGS: readonly string[] = [
  "PERCH_S3_ENDPOINT",
  "PERCH_S3_BUCKET",
  "PERCH_S3_KEY",
  "PERCH_S3_SECRET",
  "PERCH_S3_REGION",
  "PERCH_ALLOW_LOOPBACK_REDIRECTS",
  "PERCH_DEFAULT_LOCALE",
];

/** What a runner reads of its own about engines; the supervisor hands it on to its containers. */
const ENGINE_SETTINGS = ["PERCH_ACP_AGENT", "PERCH_ACP_AGENTS", "PERCH_OPENCODE_URL"];

/** Those of `names` that somebody gave a value. */
function given(source: Record<string, string | undefined>, names: readonly string[]) {
  return Object.fromEntries(names.flatMap((name) => (source[name] ? [[name, source[name]]] : [])));
}

export type PerchMode = "laptop" | "team";

/** The preview listener's port when nobody names one: beside the one-container image's own 7372. */
export const DEFAULT_PREVIEW_PORT = 7373;

/**
 * Perch's own web dev server, whose pages an api started by `bun run dev` takes for Perch's. It is
 * also the port most projects' dev servers use, so nothing else trusts it (ADR-0197). Previews are
 * kept off it in laptop mode, as they are off the public URL.
 */
export const WEB_DEV_PORT = 5173;
export const WEB_DEV_ORIGINS: readonly string[] = [
  `http://localhost:${WEB_DEV_PORT}`,
  `http://127.0.0.1:${WEB_DEV_PORT}`,
];

export type Env = {
  mode: PerchMode;
  publicUrl: string;
  previewDomain: string | undefined;
  /** The preview listener's port, and whether somebody chose it (ADR-0197). */
  previewPort: number;
  previewPortNamed: boolean;
  /** The origin PERCH_PREVIEW_URL names, never Perch's own; `previewOriginOf` has the default. */
  previewUrl: string | undefined;
  /** The command that gives an agent eyes on a preview (task 3.21); unset means off. */
  playwrightMcp: string | undefined;
  masterKey: string;
  /** Where a key that was made just now goes, once this Perch has started with it (laptop mode). */
  masterKeyFile?: string;
  /** Start although the stored credentials were sealed with another key, which is gone (ADR-0222). */
  masterKeyLost: boolean;
  sessionSecret: string;
  databaseUrl: string;
  dataDir: string;
  filesDir: string;
  runner: {
    mode: "docker" | "shared" | "inprocess";
    image: string;
    limits: string;
    idleMinutes: number;
    /** What runner containers reach the api at; the public URL when unset. */
    apiUrl: string | undefined;
    /** Volume and network names for runner containers; mirrored from the supervisor's own when unset. */
    homesVolume: string | undefined;
    projectsVolume: string | undefined;
    network: string | undefined;
    /** Which engines runner containers have, as the runner's own settings name them. */
    engines: Record<string, string>;
  };
  /** The names of settings somebody set that do nothing. */
  unusedSettings: readonly string[];
  smtpUrl: string | undefined;
  smtpFrom: string | undefined;
  /** Proxies whose X-Forwarded-For is believed: IPs, CIDR ranges or hostnames (ADR-0172). */
  trustedProxies: readonly string[];
  /** Hostnames answered besides the public URL's, the preview domain's and loopback (ADR-0172). */
  allowedHosts: readonly string[];
  telemetry: boolean;
  /** Where to look for a local Ollama, beyond the default port. */
  ollamaUrls: readonly string[];
  /** The search endpoint a bot's web_search uses; without one the tool says it is not configured. */
  search: { url: string; key: string | undefined } | undefined;
  /** Where to read extra connector manifests from, when this instance has any (task 3.11). */
  connectorsDir: string | undefined;
  /**
   * Scheduled backups (task 4.4). `dir` unset means no schedule: a backup can still be taken by
   * hand, but nothing takes one on its own.
   */
  backup: {
    dir: string | undefined;
    cron: string;
    keep: number;
    /** Whether the master key travels with the backup, or only its fingerprint. */
    includeKey: boolean;
  };
  /** Flags PERCH_FLAGS turned on. */
  flags: string[];
  otlpEndpoint: string | undefined;
  logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "silent";
  logPretty: boolean;
  /** Whether pages on WEB_DEV_PORT are Perch's own: only when Perch itself is being developed. */
  webDev: boolean;
  oidc:
    | { issuer: string; clientId: string; clientSecret: string; linkByEmail: boolean }
    | undefined;
  /** Member-supplied URLs may reach private addresses (ADR-0173). */
  outboundAllowPrivate: boolean;
  /** The longest a tool call may take before Perch cancels it. */
  toolCallMs: number;
  demoWorkspace: boolean;
  commit: string | undefined;
  port: number;
  host: string;
  /** Limits sign-in and sign-up per address even where NODE_ENV is not production. */
  authRateLimit: boolean;
};

export class EnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvError";
  }
}

/** A comma-separated list, trimmed, without empty entries. */
function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function expandHome(p: string): string {
  return p.startsWith("~") ? `${homedir()}${p.slice(1)}` : p;
}

/**
 * In laptop mode the master key is generated on first run and kept at <dataDir>/master.key (spec §8:
 * "generated in laptop mode; required in team mode"). It is written once the database has been
 * looked at (`keepMasterKey`): one that has credentials in it already needs the key they were sealed
 * with, and a new file in its place would only hide that (ADR-0222).
 */
function resolveMasterKey(
  mode: PerchMode,
  provided: string | undefined,
  dataDir: string,
): { masterKey: string; masterKeyFile?: string } {
  if (provided) {
    try {
      parseMasterKey(provided);
    } catch (error) {
      throw new EnvError(`PERCH_MASTER_KEY: ${error instanceof Error ? error.message : error}`);
    }
    return { masterKey: provided };
  }
  if (mode === "team") {
    throw new EnvError("PERCH_MASTER_KEY is required in team mode (openssl rand -base64 32)");
  }
  const keyPath = join(dataDir, "master.key");
  if (existsSync(keyPath)) return { masterKey: readFileSync(keyPath, "utf8").trim() };
  return { masterKey: generateMasterKey(), masterKeyFile: keyPath };
}

/** Writes down the key that was made for this start, when one was. */
export function keepMasterKey(env: Pick<Env, "masterKey" | "masterKeyFile">): void {
  if (!env.masterKeyFile) return;
  mkdirSync(dirname(env.masterKeyFile), { recursive: true });
  writeFileSync(env.masterKeyFile, `${env.masterKey}\n`, { mode: 0o600 });
}

/** better-auth's secret is derived from the master key when PERCH_SESSION_SECRET is unset (spec §8). */
function deriveSessionSecret(masterKey: string): string {
  return new Bun.CryptoHasher("sha256").update(`perch-session:${masterKey}`).digest("base64");
}

/** The host of an address for what listens on `host`, as a URL writes it. */
export function urlHost(host: string): string {
  if (host === "0.0.0.0" || host === "::") return "localhost";
  return isIP(host) === 6 ? `[${host}]` : host;
}

/** The names one machine has for itself. */
const LOOPBACK = ["localhost", "127.0.0.1"];

/** Whether a public URL is this machine's own, by name or by number. */
export function isLoopback(publicUrl: string): boolean {
  const { hostname } = new URL(publicUrl);
  return LOOPBACK.includes(hostname) || hostname === "[::1]";
}

/**
 * The origins Perch's own pages are at: the public URL's, and in laptop mode this machine by its other
 * name, because people type `localhost` and the desktop app opens it. The port is the same, so both
 * are this very Perch.
 */
export function ownOrigins(env: Pick<Env, "mode" | "publicUrl">): readonly string[] {
  const { origin, protocol, port } = new URL(env.publicUrl);
  if (env.mode !== "laptop" || !isLoopback(env.publicUrl)) return [origin];
  const names = LOOPBACK.map((name) => new URL(`${protocol}//${name}${port && `:${port}`}`).origin);
  return [...new Set([origin, ...names])];
}

/**
 * An address on this machine by the name a request came to it by. To a browser `localhost` and
 * `127.0.0.1` are two sites, so a page on one gets no cookie into a frame on the other: a preview goes
 * by the name that the page around it has.
 */
export function atSameName(
  env: Pick<Env, "mode" | "publicUrl">,
  url: string,
  host: string | undefined,
): string {
  if (env.mode !== "laptop" || !isLoopback(env.publicUrl)) return url;
  const name = LOOPBACK.find((one) => host === one || host?.startsWith(`${one}:`));
  const at = new URL(url);
  if (!name || name === at.hostname || !LOOPBACK.includes(at.hostname)) return url;
  at.hostname = name;
  return at.href;
}

/**
 * PERCH_PREVIEW_URL as an origin. Previews run other people's pages, so an address on Perch's own
 * origin is refused here rather than served: it is the one mistake that hands them the session.
 */
function parsePreviewUrl(
  value: string | undefined,
  publicUrl: string,
  mode: PerchMode,
): string | undefined {
  if (value === undefined) return undefined;
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.search || url.hash) {
    throw new EnvError(
      `PERCH_PREVIEW_URL is a scheme, a host and a port, with no path (https://perch.example.com:8443): ${value}`,
    );
  }
  if (ownOrigins({ mode, publicUrl }).includes(url.origin)) {
    throw new EnvError(
      `PERCH_PREVIEW_URL must differ from PERCH_PUBLIC_URL in its host or its port: previews never run on Perch's own origin (${url.origin})`,
    );
  }
  if (mode === "laptop" && WEB_DEV_ORIGINS.includes(url.origin)) refuseWebDevPort();
  return url.origin;
}

function refuseWebDevPort(): never {
  throw new EnvError(
    `previews cannot be on port ${WEB_DEV_PORT} in laptop mode: it is the port of Perch's own dev server (PERCH_PREVIEW_PORT, PERCH_PREVIEW_URL)`,
  );
}

/**
 * The origin browsers find path-mode previews at: the one that was named, or in laptop mode the
 * public URL's own scheme and host at the port the listener has. A team instance has whatever proxy
 * stands in front of it, so there it is named or there are no path previews.
 */
export function previewOriginOf(
  env: Pick<Env, "mode" | "publicUrl" | "previewUrl">,
  port: number,
): string | undefined {
  if (env.previewUrl || env.mode !== "laptop") return env.previewUrl;
  const own = new URL(env.publicUrl).origin;
  const url = new URL(own);
  url.port = String(port);
  // A proxy in front may have this very port for Perch: then previews need an address by name too.
  return url.origin === own ? undefined : url.origin;
}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // An empty value is an unset one, which is how a compose file passes on what nobody set.
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
  const parsed = rawEnvSchema.safeParse(set);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new EnvError(`invalid environment: ${issues}`);
  }
  const raw = parsed.data;
  const mode: PerchMode = raw.DATABASE_URL.startsWith("pglite://") ? "laptop" : "team";
  const dataDir = resolve(expandHome(raw.PERCH_DATA_DIR ?? "~/.perch"));
  if (mode === "team" && !raw.PERCH_PUBLIC_URL) {
    throw new EnvError("PERCH_PUBLIC_URL is required in team mode");
  }
  const { masterKey, masterKeyFile } = resolveMasterKey(mode, raw.PERCH_MASTER_KEY, dataDir);
  const publicUrl = (raw.PERCH_PUBLIC_URL ?? `http://localhost:${raw.PORT}`).replace(/\/$/, "");
  if (mode === "laptop" && raw.PERCH_PREVIEW_PORT === WEB_DEV_PORT) refuseWebDevPort();
  const oidc =
    raw.PERCH_OIDC_ISSUER && raw.PERCH_OIDC_CLIENT_ID && raw.PERCH_OIDC_CLIENT_SECRET
      ? {
          issuer: raw.PERCH_OIDC_ISSUER,
          clientId: raw.PERCH_OIDC_CLIENT_ID,
          clientSecret: raw.PERCH_OIDC_CLIENT_SECRET,
          linkByEmail: raw.PERCH_OIDC_LINK_BY_EMAIL,
        }
      : undefined;
  return {
    mode,
    publicUrl,
    previewDomain: raw.PERCH_PREVIEW_DOMAIN,
    previewPort: raw.PERCH_PREVIEW_PORT ?? DEFAULT_PREVIEW_PORT,
    previewPortNamed: raw.PERCH_PREVIEW_PORT !== undefined,
    previewUrl: parsePreviewUrl(raw.PERCH_PREVIEW_URL, publicUrl, mode),
    playwrightMcp: raw.PERCH_PLAYWRIGHT_MCP,
    masterKey,
    ...(masterKeyFile ? { masterKeyFile } : {}),
    masterKeyLost: raw.PERCH_MASTER_KEY_LOST,
    sessionSecret: raw.PERCH_SESSION_SECRET ?? deriveSessionSecret(masterKey),
    databaseUrl: raw.DATABASE_URL,
    dataDir,
    filesDir: raw.PERCH_FILES_DIR ?? (mode === "laptop" ? join(dataDir, "files") : "/data/files"),
    runner: {
      mode: raw.PERCH_RUNNER_MODE ?? (mode === "laptop" ? "inprocess" : "docker"),
      image: raw.PERCH_RUNNER_IMAGE ?? "ghcr.io/12burb/perch-runner:latest",
      limits: raw.PERCH_RUNNER_LIMITS,
      idleMinutes: raw.PERCH_RUNNER_IDLE_MINUTES,
      apiUrl: raw.PERCH_RUNNER_API_URL,
      homesVolume: raw.PERCH_RUNNER_HOMES_VOLUME,
      projectsVolume: raw.PERCH_RUNNER_PROJECTS_VOLUME,
      network: raw.PERCH_RUNNER_NETWORK,
      engines: given(source, ENGINE_SETTINGS),
    },
    unusedSettings: Object.keys(given(source, UNUSED_SETTINGS)),
    smtpUrl: raw.PERCH_SMTP_URL,
    smtpFrom: raw.PERCH_SMTP_FROM,
    trustedProxies: list(raw.PERCH_TRUSTED_PROXIES),
    allowedHosts: list(raw.PERCH_ALLOWED_HOSTS).map((host) => host.toLowerCase()),
    telemetry: raw.PERCH_TELEMETRY,
    ollamaUrls: (raw.PERCH_OLLAMA_URL ?? "")
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    connectorsDir: raw.PERCH_CONNECTORS_DIR,
    backup: {
      dir: raw.PERCH_BACKUP_DIR ? resolve(expandHome(raw.PERCH_BACKUP_DIR)) : undefined,
      cron: raw.PERCH_BACKUP_CRON,
      keep: raw.PERCH_BACKUP_KEEP,
      includeKey: raw.PERCH_BACKUP_INCLUDE_KEY,
    },
    search: raw.PERCH_SEARCH_URL
      ? { url: raw.PERCH_SEARCH_URL, key: raw.PERCH_SEARCH_KEY }
      : undefined,
    flags: (raw.PERCH_FLAGS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    otlpEndpoint: raw.PERCH_OTLP_ENDPOINT,
    logLevel: raw.PERCH_LOG_LEVEL,
    logPretty: raw.PERCH_LOG_PRETTY ?? false,
    webDev: mode === "laptop" && (raw.PERCH_WEB_DEV ?? false),
    oidc,
    outboundAllowPrivate: raw.PERCH_OUTBOUND_ALLOW_PRIVATE ?? mode === "laptop",
    toolCallMs: Math.round(raw.PERCH_TOOL_CALL_MINUTES * 60_000),
    demoWorkspace: raw.PERCH_DEMO_WORKSPACE ?? true,
    commit: raw.PERCH_COMMIT,
    port: raw.PORT,
    host: raw.HOST,
    // better-auth goes by NODE_ENV, which the one-container image leaves unset (ADR-0195).
    authRateLimit: Boolean(raw.PERCH_CONTAINER_IMAGE),
  };
}

/** The keys pino redacts from every log line (spec §9.1: secrets redacted by key list). */
export const REDACTED_KEYS = [
  "authorization",
  "cookie",
  "set-cookie",
  "password",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "secret",
  "client_secret",
  "api_key",
  "apiKey",
  "masterKey",
  "sessionSecret",
  "ciphertext",
  "privateKey",
  "private_key",
  "PERCH_MASTER_KEY",
  "PERCH_SESSION_SECRET",
  "PERCH_OIDC_CLIENT_SECRET",
  "PERCH_S3_SECRET",
] as const;
