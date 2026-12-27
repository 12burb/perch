import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderInit, writeInit } from "../src/commands/init.ts";
import { main } from "../src/index.ts";
import { currentVersion } from "../src/upgrade.ts";

const base = {
  dir: "",
  publicUrl: "https://perch.example.com/",
  dnsProvider: "cloudflare",
  telemetry: false,
  imageTag: "1.2.3",
  force: false,
};
const secrets = { masterKey: "MASTERKEY", postgresPassword: "PGPASS" };

describe("perch init (task 0.13)", () => {
  test("renders .env with the public origin, generated secrets, pinned images, and telemetry off", () => {
    const files = renderInit(base, secrets);
    expect(files.env).toContain("PERCH_PUBLIC_URL=https://perch.example.com\n");
    expect(files.env).toContain("PERCH_MASTER_KEY=MASTERKEY\n");
    expect(files.env).toContain("POSTGRES_PASSWORD=PGPASS\n");
    expect(files.env).toContain("PERCH_IMAGE_TAG=1.2.3\n");
    expect(files.env).toContain("PERCH_TELEMETRY=off\n");
    expect(files.env).not.toContain("\nPERCH_PREVIEW_DOMAIN=");
    expect(files.caddyfile).toContain("{$PERCH_PUBLIC_URL}");
    expect(files.caddyfile).not.toContain("PERCH_PREVIEW_DOMAIN");
    expect(files.compose).toMatch(/ghcr\.io\/12burb\/perch-api:\$\{PERCH_IMAGE_TAG:-latest\}/);
    expect(files.compose).toContain("/var/run/docker.sock");
    // Only the supervisor mounts the Docker socket (spec §1.6).
    expect(files.compose.split("/var/run/docker.sock:/var/run/docker.sock").length - 1).toBe(1);
  });

  test("a preview domain adds the wildcard Caddyfile and the DNS settings", () => {
    const files = renderInit(
      { ...base, previewDomain: "preview.example.com", dnsToken: "tok", telemetry: true },
      secrets,
    );
    expect(files.env).toContain("PERCH_PREVIEW_DOMAIN=preview.example.com\n");
    expect(files.env).toContain("CADDY_DNS_PROVIDER=cloudflare\n");
    expect(files.env).toContain("CADDY_DNS_TOKEN=tok\n");
    expect(files.env).toContain("PERCH_TELEMETRY=on\n");
    expect(files.caddyfile).toContain("*.{$PERCH_PREVIEW_DOMAIN}");
    expect(files.caddyfile).toContain("dns {$CADDY_DNS_PROVIDER} {$CADDY_DNS_TOKEN}");
  });

  test("previews get an origin of their own beside Perch's, in every file that needs it (ADR-0197)", () => {
    const files = renderInit(base, secrets);
    expect(files.env).toContain("\nPERCH_PREVIEW_URL=https://perch.example.com:8443\n");
    const wildcard = renderInit({ ...base, previewDomain: "preview.example.com" }, secrets);
    expect(wildcard.env).toContain("\nPERCH_PREVIEW_URL=https://perch.example.com:8443\n");
    for (const { caddyfile } of [files, wildcard]) {
      expect(caddyfile).toContain("{$PERCH_PREVIEW_URL} {");
      expect(caddyfile).toContain("reverse_proxy api:7373");
    }
    const named = renderInit({ ...base, previewUrl: "https://previews.example.dev/" }, secrets);
    expect(named.env).toContain("\nPERCH_PREVIEW_URL=https://previews.example.dev\n");
    // The same address twice is the one thing it must not be.
    const twice = { ...base, publicUrl: "https://perch.example.com:8443" };
    expect(() => renderInit(twice, secrets)).toThrow("--preview-url");
    expect(() => renderInit({ ...base, previewUrl: base.publicUrl }, secrets)).toThrow(
      "--preview-url",
    );
  });

  test("writes the three files with a private .env and refuses to overwrite without --force", () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-init-"));
    try {
      const options = { ...base, dir };
      const written = writeInit(options, renderInit(options, secrets));
      expect(written.map((p) => p.slice(dir.length + 1))).toEqual([
        ".env",
        "docker-compose.yml",
        "Caddyfile",
      ]);
      // POSIX permissions only; Windows has no mode bits to check.
      if (process.platform !== "win32")
        expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toContain(
        "pgvector/pgvector:0.8.6-pg16",
      );
      expect(() => writeInit(options, renderInit(options, secrets))).toThrow(/--force/);
      writeInit({ ...options, force: true }, renderInit(options, secrets));
      expect(existsSync(join(dir, "Caddyfile"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  test("the command line: --yes without --public-url fails; with it, files are written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-init-cli-"));
    try {
      expect(await main(["init", "--yes", "--dir", dir])).toBe(2);
      expect(
        await main([
          "init",
          "--yes",
          "--dir",
          dir,
          "--public-url",
          "https://perch.example.com",
          "--image-tag",
          "0.1.0",
        ]),
      ).toBe(0);
      const env = readFileSync(join(dir, ".env"), "utf8");
      expect(env).toContain("PERCH_IMAGE_TAG=0.1.0");
      expect(env).toMatch(/PERCH_MASTER_KEY=[A-Za-z0-9+/=]{40,}/);
      // Again with --force, as somebody refreshing the compose file would: the new settings are
      // in, and the two secrets the existing data depends on are the ones it had.
      const again = ["init", "--yes", "--dir", dir, "--public-url", "https://perch.example.com"];
      writeFileSync(join(dir, ".env"), `${env}PERCH_SMTP_URL=smtp://mail.example.com\n`);
      expect(await main([...again, "--image-tag", "0.2.0", "--force"])).toBe(0);
      const refreshed = readFileSync(join(dir, ".env"), "utf8");
      expect(refreshed).toContain("PERCH_IMAGE_TAG=0.2.0");
      for (const name of ["PERCH_MASTER_KEY", "POSTGRES_PASSWORD"]) {
        const line = new RegExp(`^${name}=.+$`, "m");
        expect(line.exec(refreshed)?.[0], name).toBe(line.exec(env)?.[0] ?? "missing");
      }
      expect(readFileSync(join(dir, ".env.old"), "utf8")).toContain("PERCH_SMTP_URL=");
      expect(await main(["nope"])).toBe(2);
      expect(await main([])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

/**
 * A deployment is upgraded from its own directory, which is where every other command of it is run.
 * Its two secrets open the data it already has, so they are kept or the command stops: a new pair
 * would lock the deployment out of its own database and vault.
 */
describe("perch init in a directory that is a deployment", () => {
  const url = ["--public-url", "https://perch.example.com"];
  const secretsOf = (text: string) =>
    ["PERCH_MASTER_KEY", "POSTGRES_PASSWORD"].map(
      (name) => new RegExp(`^${name}=.+$`, "m").exec(text)?.[0] ?? `no ${name}`,
    );

  /** Runs the command somewhere, and gives its exit code and all it said. */
  async function init(cwd: string, ...args: string[]): Promise<{ code: number; said: string }> {
    const said: string[] = [];
    const { log, error } = console;
    const from = process.cwd();
    console.log = (line: string) => said.push(line);
    console.error = (line: string) => said.push(line);
    process.chdir(cwd);
    try {
      return { code: await main(["init", "--yes", ...args]), said: said.join("\n") };
    } finally {
      process.chdir(from);
      Object.assign(console, { log, error });
    }
  }

  /** A deployment as `perch init` first writes one, in the `perch` of a directory of its own. */
  async function deployed(work: (home: string, dir: string, env: string) => Promise<void>) {
    const home = mkdtempSync(join(tmpdir(), "perch-init-home-"));
    try {
      expect((await init(home, ...url, "--image-tag", "0.1.0")).code).toBe(0);
      const dir = join(home, "perch");
      await work(home, dir, readFileSync(join(dir, ".env"), "utf8"));
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  test("it works on that deployment, from inside or from beside, and the secrets stay", async () => {
    await deployed(async (home, dir, env) => {
      const asked = await init(dir, ...url);
      expect(asked.code).toBe(1);
      expect(asked.said).toContain("--force");
      expect(readFileSync(join(dir, ".env"), "utf8")).toBe(env);

      for (const [cwd, tag, next] of [
        [dir, "0.2.0", "next: docker compose up -d"],
        [home, "0.3.0", "next: cd ./perch && docker compose up -d"],
      ] as const) {
        const done = await init(cwd, "--force", ...url, "--image-tag", tag);
        expect(done.code).toBe(0);
        expect(done.said).toContain(next);
        const refreshed = readFileSync(join(dir, ".env"), "utf8");
        expect(refreshed).toContain(`PERCH_IMAGE_TAG=${tag}`);
        expect(secretsOf(refreshed)).toEqual(secretsOf(env));
        expect(readdirSync(home)).toEqual(["perch"]);
        expect(existsSync(join(dir, "perch"))).toBe(false);
      }
    });
  });

  test("a second one is not written from inside the first, not by name either", async () => {
    await deployed(async (_home, dir) => {
      for (const to of ["./perch", "../other"]) {
        const refused = await init(dir, "--force", "--dir", to, ...url);
        expect(refused.code, to).toBe(2);
        expect(refused.said).toContain("without --dir");
        expect(existsSync(join(dir, to))).toBe(false);
      }
    });
  });

  test("a secret it cannot find is not made up: nothing is written, and it says which", async () => {
    await deployed(async (_home, dir, env) => {
      const path = join(dir, ".env");
      for (const [name, text] of [
        ["POSTGRES_PASSWORD", env.replace(/^POSTGRES_PASSWORD=.*\n/m, "")],
        ["POSTGRES_PASSWORD", env.replace(/^POSTGRES_PASSWORD=.*$/m, 'POSTGRES_PASSWORD=""')],
        ["PERCH_MASTER_KEY", env.replace(/^PERCH_MASTER_KEY=/m, "# PERCH_MASTER_KEY=")],
      ] as const) {
        writeFileSync(path, text);
        const refused = await init(dir, "--force", ...url);
        expect(refused.code).toBe(1);
        expect(refused.said).toContain(name);
        expect(readFileSync(path, "utf8")).toBe(text);
      }
      // The whole file gone, and the deployment's others still there.
      rmSync(path);
      const refused = await init(dir, "--force", ...url);
      expect(refused.code).toBe(1);
      expect(refused.said).toContain("PERCH_MASTER_KEY");
      expect(readdirSync(dir).sort()).toEqual(["Caddyfile", "docker-compose.yml"]);
    });
  });

  test("a secret somebody wrote by hand is kept as it is written, quotes and all", async () => {
    await deployed(async (_home, dir, env) => {
      const path = join(dir, ".env");
      // Compose reads a $ inside single quotes as itself, and without them as a variable.
      const own = "POSTGRES_PASSWORD='pa$$word # 1'";
      const [key] = secretsOf(env);
      const text = env.replace(/^POSTGRES_PASSWORD=.*$/m, () => `POSTGRES_PASSWORD=older\n${own}`);
      writeFileSync(path, text.replace(/^PERCH_MASTER_KEY=/m, "export PERCH_MASTER_KEY="));
      expect((await init(dir, "--force", ...url)).code).toBe(0);
      expect(secretsOf(readFileSync(path, "utf8"))).toEqual([key ?? "", own]);
    });
  });

  test("nothing is written when one of the files is in the way", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-init-half-"));
    try {
      writeFileSync(join(dir, "Caddyfile"), "mine\n");
      expect((await init(dir, "--dir", ".", ...url)).code).toBe(1);
      expect(readdirSync(dir)).toEqual(["Caddyfile"]);
      // A compose file of something else is no deployment of Perch's.
      mkdirSync(join(dir, "elsewhere"));
      writeFileSync(join(dir, "elsewhere", "docker-compose.yml"), "services: {}\n");
      expect((await init(join(dir, "elsewhere"), ...url)).code).toBe(0);
      expect(existsSync(join(dir, "elsewhere", "perch", ".env"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  test("an address that is not one stops it, with nothing written", async () => {
    const home = mkdtempSync(join(tmpdir(), "perch-init-address-"));
    try {
      for (const [flag, value] of [
        ["--preview-url", "perch.example.com:8443"],
        ["--preview-url", "https://perch.example.com:8443/previews"],
        ["--preview-url", "ftp://perch.example.com:8443"],
        ["--public-url", "perch.example.com:443"],
      ] as const) {
        const refused = await init(home, ...url, flag, value);
        expect(refused.code, value).toBe(2);
        expect(refused.said).toContain(value);
        expect(refused.said).toContain(flag);
      }
      expect(readdirSync(home)).toEqual([]);

      // One that is, on a port the compose file does not open: that is said.
      const usual = await init(home, "--dir", "usual", ...url);
      expect(usual.said).not.toContain("publish");
      const other = await init(home, "--dir", "a", ...url, "--preview-url", `${url[1]}:9443`);
      expect(other.code).toBe(0);
      expect(other.said).toContain("9443:9443");
      const own = await init(home, "--dir", "b", "--public-url", "http://perch.lan:8080");
      expect(own.said).toContain("8080:8080");

      // And a DNS provider that is not in the published Caddy, with the name to give the one that is.
      const wildcard = [...url, "--preview-domain", "preview.example.com"];
      const built = await init(home, "--dir", "c", ...wildcard, "--dns-provider", "route53");
      expect(built.code).toBe(0);
      expect(built.said).toContain("CADDY_DNS_MODULE=github.com/caddy-dns/route53");
      expect(built.said).toContain("PERCH_CADDY_IMAGE=perch-caddy:route53");
      expect(readFileSync(join(home, "c", "docker-compose.yml"), "utf8")).toContain(
        "${PERCH_CADDY_IMAGE:-",
      );
      const shipped = await init(home, "--dir", "d", ...wildcard);
      expect(shipped.said).not.toContain("CADDY_DNS_MODULE");
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

/**
 * What a downloaded binary answers before it is asked to do anything (v0.3.0's own first minute):
 * the version, and a diagnostic that does not cry wolf about the web app it is carrying.
 */
describe("the first thing anybody types", () => {
  test("`perch --version`, `-v` and `version` all say the version", async () => {
    for (const argv of [["--version"], ["-v"], ["version"]]) {
      const said: string[] = [];
      const log = console.log;
      console.log = (line: string) => said.push(String(line));
      try {
        expect(await main(argv)).toBe(0);
      } finally {
        console.log = log;
      }
      expect(said.join("\n").trim()).toBe(currentVersion());
    }
  });

  test("the help lists it, so it is discoverable from the binary itself", async () => {
    const said: string[] = [];
    const log = console.log;
    console.log = (line: string) => said.push(String(line));
    try {
      expect(await main(["help"])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(said.join("\n")).toContain("version");
  });
});
