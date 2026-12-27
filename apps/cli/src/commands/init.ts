/**
 * `perch init` (spec §8): writes .env (generated master key and Postgres password, the public URL,
 * the telemetry choice), the pinned docker-compose.yml, and the Caddyfile (with the preview wildcard
 * when a preview domain is given) into a directory. Interactive when a TTY is attached and a value
 * is missing; otherwise the flags are required.
 *
 * In a directory that is a deployment already it is about that one, never a second beside it: the
 * compose file names its project, so on one host a second one takes the first one's containers and
 * volumes, with secrets that open neither.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateMasterKey } from "@perch/vault";
import caddyfile from "../../../../deploy/Caddyfile" with { type: "text" };
import caddyfilePreview from "../../../../deploy/Caddyfile.preview" with { type: "text" };
import compose from "../../../../deploy/docker-compose.yml" with { type: "text" };
import { CLI_VERSION } from "../version.ts";

const HELP = `perch init [options]

Options:
  --dir <path>              where to write the files (default: ./perch, or the current directory when
                            it is a deployment already)
  --public-url <url>        PERCH_PUBLIC_URL, the URL people will use (https://perch.example.com)
  --preview-url <url>       PERCH_PREVIEW_URL, the origin previews run on: another port or host than
                            the public URL's (default: the public URL's host on port 8443)
  --preview-domain <host>   PERCH_PREVIEW_DOMAIN for wildcard previews (optional)
  --dns-provider <name>     Caddy DNS-challenge provider for the wildcard (default: cloudflare; any other
                            needs a caddy image you build with its module, docs/deploy.md)
  --dns-token <token>       the provider token (optional; can be added to .env later)
  --telemetry               opt in to the daily anonymous ping (off by default; the wizard asks too)
  --image-tag <tag>         perch image tag to pin (default: this CLI's version)
  --force                   overwrite files that already exist; an existing .env keeps its
                            PERCH_MASTER_KEY and POSTGRES_PASSWORD, and is copied to .env.old. A
                            deployment whose .env lacks one of them is left alone
  --yes                     never prompt; fail when a required value is missing
  -h, --help                show this help`;

export type InitOptions = {
  dir: string;
  publicUrl: string;
  /** Where previews run (ADR-0197): port 8443 of the public URL's host when unset. */
  previewUrl?: string;
  previewDomain?: string;
  dnsProvider: string;
  dnsToken?: string;
  telemetry: boolean;
  imageTag: string;
  force: boolean;
};

export type InitFiles = { env: string; compose: string; caddyfile: string };

function randomPassword(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

export type InitSecrets = { masterKey: string; postgresPassword: string };

function textOf(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * What a directory's .env sets the two secrets to; empty where it does not. As it is written there,
 * quotes and all, so that written back it means the same to compose, which takes the last of two.
 */
function secretsIn(dir: string): InitSecrets {
  const text = textOf(join(resolve(dir), ".env"));
  const written = (name: string) => {
    const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`, "gm");
    const value = [...text.matchAll(line)].at(-1)?.[1]?.trim() ?? "";
    // Nothing, or nothing in quotes, with or without a comment after it.
    return /^(["']?)\1\s*(#.*)?$/.test(value) ? "" : value;
  };
  return { masterKey: written("PERCH_MASTER_KEY"), postgresPassword: written("POSTGRES_PASSWORD") };
}

const COMPOSE_FILES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
] as const;

/** Whether a directory is a Perch deployment: a compose file of Perch's, or one beside its key. */
function isDeployment(dir: string): boolean {
  const files = COMPOSE_FILES.map((name) => join(resolve(dir), name)).filter(existsSync);
  if (files.length === 0) return false;
  return files.some((file) => /perch-api/.test(textOf(file))) || secretsIn(dir).masterKey !== "";
}

/**
 * The two secrets a deployment cannot change its mind about: the vault is sealed with the one, and
 * the database volume was initialised with the other. A directory that already has them keeps them,
 * so `--force` refreshes a deployment's files rather than locking it out of its own data. A
 * deployment that does not say what they are gets no new ones either, since its data would not open
 * with them.
 */
export function initSecrets(dir: string): InitSecrets {
  const { masterKey, postgresPassword } = secretsIn(dir);
  const missing = [
    ...(masterKey ? [] : ["PERCH_MASTER_KEY"]),
    ...(postgresPassword ? [] : ["POSTGRES_PASSWORD"]),
  ];
  if (missing.length > 0 && isDeployment(dir)) {
    throw new Error(
      `${resolve(dir)} is a Perch deployment, and its .env does not set ${missing.join(" or ")}. A new one would not open the data it has: put the old value back in ${join(resolve(dir), ".env")} and run this again. For a new deployment, name another directory with --dir`,
    );
  }
  return {
    masterKey: masterKey || generateMasterKey(),
    postgresPassword: postgresPassword || randomPassword(),
  };
}

/** An http(s) address; null when it is none, `host:port` without a scheme included. */
function addressOf(value: string): URL | null {
  const url = URL.canParse(value) ? new URL(value) : null;
  return url && /^https?:$/.test(url.protocol) ? url : null;
}

/** The ports the compose file opens on the host. */
const PUBLISHED = new Set([...compose.matchAll(/^ +- "(\d+):\d+"$/gm)].map((match) => match[1]));

/** What there is left to do for addresses on ports the compose file does not open. */
function portsToPublish(addresses: readonly string[]): string {
  const ports = addresses.map((address) => {
    const { port, protocol } = new URL(address);
    return port || (protocol === "https:" ? "443" : "80");
  });
  return [...new Set(ports)]
    .filter((port) => !PUBLISHED.has(port))
    .map(
      (port) =>
        `\n\nport ${port} is not one docker-compose.yml opens: publish it on its caddy service ("${port}:${port}"), and let it through the firewall.`,
    )
    .join("");
}

/** The provider whose module the published Caddy image has. */
const BUILT_IN_DNS = "cloudflare";

/** What there is left to do for a DNS provider that Caddy's published image cannot speak to. */
function imageToBuild(options: InitOptions): string {
  if (!options.previewDomain || options.dnsProvider === BUILT_IN_DNS) return "";
  const { dnsProvider: name } = options;
  const image = `perch-caddy:${name}`;
  return [
    `\n\nthe published caddy image has ${BUILT_IN_DNS}'s DNS module only, and does not start with ${name} in the Caddyfile. Build one that has it, and set PERCH_CADDY_IMAGE=${image} in .env:`,
    `  docker build -t ${image} -f Dockerfile.caddy \\`,
    `    --build-arg CADDY_DNS_MODULE=github.com/caddy-dns/${name} \\`,
    "    'https://github.com/12burb/perch.git#main:deploy'",
  ].join("\n");
}

/** The origin previews get: the one asked for, or the public URL's host on the port Caddy has for them. */
function previewOrigin(options: InitOptions): string {
  const own = new URL(options.publicUrl);
  const url = new URL(options.previewUrl ?? own.origin);
  if (options.previewUrl === undefined) url.port = "8443";
  if (url.origin !== own.origin) return url.origin;
  throw new Error(
    `previews cannot run on Perch's own address (${own.origin}): pass --preview-url with another port or host`,
  );
}

/** Renders the three files; pure so tests can check the exact output. */
export function renderInit(
  options: InitOptions,
  secrets: InitSecrets = initSecrets(options.dir),
): InitFiles {
  const url = new URL(options.publicUrl);
  const lines = [
    "# Written by perch init. Keep this file private; PERCH_MASTER_KEY encrypts every credential.",
    `PERCH_PUBLIC_URL=${url.origin}`,
    "# Previews run on an origin of their own: the same host on Caddy's other port, which a firewall in",
    "# front has to let through, or a hostname that leads to the same Caddy.",
    `PERCH_PREVIEW_URL=${previewOrigin(options)}`,
    `PERCH_MASTER_KEY=${secrets.masterKey}`,
    `POSTGRES_PASSWORD=${secrets.postgresPassword}`,
    `PERCH_IMAGE_TAG=${options.imageTag}`,
    `PERCH_TELEMETRY=${options.telemetry ? "on" : "off"}`,
    "PERCH_RUNNER_MODE=docker",
    "PERCH_LOG_LEVEL=info",
  ];
  if (options.previewDomain) {
    lines.push(
      `PERCH_PREVIEW_DOMAIN=${options.previewDomain}`,
      `CADDY_DNS_PROVIDER=${options.dnsProvider}`,
      `CADDY_DNS_TOKEN=${options.dnsToken ?? ""}`,
    );
  } else {
    lines.push(
      "# PERCH_PREVIEW_DOMAIN=preview.example.com  (unset: every preview is at the URL above)",
    );
  }
  lines.push(
    "# PERCH_SMTP_URL=smtp://user:pass@host:587    (unset: no mail; invite links are shown to the inviter)",
  );
  return {
    env: `${lines.join("\n")}\n`,
    compose,
    caddyfile: options.previewDomain ? caddyfilePreview : caddyfile,
  };
}

export function writeInit(options: InitOptions, files: InitFiles): string[] {
  const dir = resolve(options.dir);
  const targets: Array<[string, string]> = [
    [".env", files.env],
    ["docker-compose.yml", files.compose],
    ["Caddyfile", files.caddyfile],
  ];
  // Before any is written: half a deployment, with a new key in it, is worse than none.
  const inTheWay = targets.map(([name]) => join(dir, name)).find(existsSync);
  if (inTheWay && !options.force) throw new Error(`${inTheWay} exists; pass --force to overwrite`);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [name, content] of targets) {
    const path = join(dir, name);
    // What else was set in it (mail, sign-in, limits) is the operator's to carry over.
    if (name === ".env" && existsSync(path)) copyFileSync(path, `${path}.old`);
    writeFileSync(path, content, { mode: name === ".env" ? 0o600 : 0o644 });
    written.push(path);
  }
  return written;
}

async function ask(question: string, fallback?: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return fallback;
  const answer = prompt(fallback ? `${question} [${fallback}]` : question);
  return answer?.trim() || fallback;
}

export async function runInit(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string" },
      "public-url": { type: "string" },
      "preview-url": { type: "string" },
      "preview-domain": { type: "string" },
      "dns-provider": { type: "string" },
      "dns-token": { type: "string" },
      telemetry: { type: "boolean" },
      "image-tag": { type: "string" },
      force: { type: "boolean" },
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const here = isDeployment(".");
  const dir = values.dir ?? (here ? "." : "./perch");
  // Its files alone may be a checkout's; with a secret beside them it is somebody's Perch.
  const { masterKey, postgresPassword } = secretsIn(".");
  const inUse = here && Boolean(masterKey || postgresPassword);
  if (inUse && resolve(dir) !== resolve(".") && !isDeployment(dir)) {
    console.error(
      `${resolve(".")} is a Perch deployment, and one in ${resolve(dir)} would take its containers and volumes over with other secrets. To renew this one, run perch init here without --dir. To write files for another host, run it from another directory`,
    );
    return 2;
  }
  const interactive = !values.yes && process.stdin.isTTY;
  const publicUrl =
    values["public-url"] ??
    (interactive ? await ask("Public URL (https://perch.example.com)") : undefined);
  if (!publicUrl) {
    console.error(`--public-url is required (or run perch init in a terminal)\n\n${HELP}`);
    return 2;
  }
  if (!addressOf(publicUrl)) {
    console.error(`--public-url is a whole address (https://perch.example.com): ${publicUrl}`);
    return 2;
  }
  const previewUrl = values["preview-url"];
  if (previewUrl !== undefined) {
    const url = addressOf(previewUrl);
    // The api asks the same of PERCH_PREVIEW_URL, and does not start without it.
    if (url?.pathname !== "/" || url.search || url.hash) {
      console.error(
        `--preview-url is a scheme, a host and a port, with no path (https://perch.example.com:8443): ${previewUrl}`,
      );
      return 2;
    }
  }
  const previewDomain =
    values["preview-domain"] ??
    (interactive ? await ask("Preview wildcard domain (blank for path mode)") : undefined);
  let telemetry = values.telemetry ?? false;
  if (values.telemetry === undefined && interactive) {
    telemetry = confirm("Send a daily anonymous ping (docs/telemetry.md lists every field)?");
  }
  const options: InitOptions = {
    dir,
    publicUrl,
    ...(previewUrl ? { previewUrl } : {}),
    ...(previewDomain ? { previewDomain } : {}),
    dnsProvider: values["dns-provider"] ?? BUILT_IN_DNS,
    ...(values["dns-token"] ? { dnsToken: values["dns-token"] } : {}),
    telemetry,
    imageTag: values["image-tag"] ?? CLI_VERSION,
    force: values.force ?? false,
  };
  try {
    const written = writeInit(options, renderInit(options));
    const enter = resolve(dir) === resolve(".") ? "" : `cd ${dir} && `;
    console.log(
      `wrote\n  ${written.join("\n  ")}${portsToPublish([publicUrl, previewOrigin(options)])}${imageToBuild(options)}\n\nnext: ${enter}docker compose up -d, then open ${new URL(publicUrl).origin} to finish setup.`,
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
