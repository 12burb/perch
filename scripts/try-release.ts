#!/usr/bin/env bun
/**
 * Runs what a release is about to publish, on this machine, the way somebody who downloads it would
 * (ADR-0226): the `perch` binary for this platform, the npm packages out of their tarballs, or a
 * container image. The release signs and names nothing before this has passed for all of them, each on a
 * machine of its own kind; `apps/cli/test/build.test.ts` holds every push to the same.
 *
 *   bun scripts/try-release.ts --version 1.2.3 --dir dist/cli          # this platform's binary
 *   bun scripts/try-release.ts --version 1.2.3 --npm dist/npm          # the packages' .tgz files
 *   bun scripts/try-release.ts --version 1.2.3 --image api --ref ghcr.io/12burb/perch-api@sha256:…
 */
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

/** What the release calls the binary for this machine (`scripts/build-cli.ts`). */
export function ownBinary(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return platform === "win32" ? "perch-windows-x64.exe" : `perch-${platform}-${arch}`;
}

function run(command: string[], cwd: string): string {
  const proc = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const said = proc.stdout.toString();
  if (proc.exitCode !== 0) {
    throw new Error(
      `${command.join(" ")} exited with ${proc.exitCode ?? proc.signalCode}:\n${said}${proc.stderr}`,
    );
  }
  return said;
}

/** Works in a directory of its own, away from the checkout: what is published has none around it. */
function elsewhere<T>(work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "perch-try-"));
  try {
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Asks a perch its version, and to look itself over: `doctor` opens a database, starts the bot sandbox
 * and looks for the web app, which are the files a build has left behind before.
 */
export function tryPerch(command: string[], version: string, dataDir?: string): string {
  return elsewhere((dir) => {
    const said = run([...command, "--version"], dir).trim();
    if (said !== version) throw new Error(`it says it is ${said}, and this is ${version}`);
    const checks = run([...command, "doctor", "--data-dir", dataDir ?? join(dir, "data")], dir);
    for (const name of ["database (PGlite)", "bot sandbox", "web build"]) {
      if (!checks.split("\n").some((line) => line.startsWith(`ok    ${name}`))) {
        throw new Error(`doctor does not say that ${name} is well:\n${checks}`);
      }
    }
    return checks;
  });
}

/** Installs a package from its tarball, as from the registry, and hands over where it landed. */
export function withInstalled<T>(tarball: string, name: string, work: (dir: string) => T): T {
  return elsewhere((dir) => {
    writeFileSync(join(dir, "package.json"), '{ "name": "somebody", "private": true }\n');
    run(["bun", "add", resolve(tarball)], dir);
    return work(join(dir, "node_modules", name));
  });
}

const docker = (...args: string[]) => run(["docker", ...args], tmpdir());

/** What each image is asked, by the name it has in release.yml: enough to know that it starts. */
const IMAGES: Record<string, (ref: string, version: string) => string | Promise<string>> = {
  one: (ref, version) => tryPerch(["docker", "run", "--rm", ref], version, "/data"),

  // The api on a database of its own, until it answers.
  api: async (ref, version) => {
    const given = docker("run", "--rm", "--entrypoint", "printenv", ref, "PERCH_VERSION").trim();
    if (given !== version) throw new Error(`it was built as ${given}, and this is ${version}`);
    const id = docker("run", "-d", "-e", "DATABASE_URL=pglite:///tmp/db", ref).trim();
    try {
      const ask =
        'const r = await fetch("http://127.0.0.1:3000/api/health"); console.log(await r.text())';
      let last = "";
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          last = docker("exec", id, "bun", "-e", ask);
          if ((JSON.parse(last) as { status?: string }).status === "ok") return last;
        } catch (error) {
          last = String(error);
        }
        await Bun.sleep(2_000);
      }
      throw new Error(`it does not get well: ${last}\n${docker("logs", id)}`);
    } finally {
      docker("rm", "-f", id);
    }
  },

  // Every CLI in its manifest starts, and so does the agent, which wants to be told where the api is.
  runner: (ref) => {
    const asked = [
      "set -e",
      'for one in $(jq -r ".agents[].command" /opt/perch/agents.json) hermes; do "$one" --version; done',
      "tmux -V",
      "bun /opt/perch/apps/runner/src/main.ts 2>&1 | tee /tmp/agent || true",
      'grep -q "PERCH_API_URL and PERCH_RUNNER_TOKEN are required" /tmp/agent',
    ].join("\n");
    return docker("run", "--rm", "--entrypoint", "bash", ref, "-c", asked);
  },

  // The proxy, with the module for wildcard certificates built in.
  caddy: (ref) => {
    const modules = docker("run", "--rm", ref, "caddy", "list-modules", "--versions");
    const dns = modules.split("\n").find((line) => line.startsWith("dns.providers."));
    if (!dns) throw new Error("it has no DNS module");
    return `${docker("run", "--rm", ref, "caddy", "version")}${dns}`;
  },
};

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      dir: { type: "string" },
      npm: { type: "string" },
      image: { type: "string" },
      ref: { type: "string" },
    },
  });
  const { version, dir, npm, image, ref } = values;
  if (!version || !(dir || npm || (image && ref))) {
    throw new Error("--version, and --dir, --npm, or --image with --ref, are required");
  }
  if (dir) {
    const binary = resolve(dir, ownBinary());
    // An artifact does not carry the mode it was uploaded with.
    chmodSync(binary, 0o755);
    console.log(`${binary}:\n${tryPerch([binary], version)}`);
  }
  if (npm) {
    const packed = (name: string) => {
      const file = `${name}-${version}.tgz`;
      if (!readdirSync(npm).includes(file)) throw new Error(`${npm} has no ${file}`);
      return join(npm, file);
    };
    withInstalled(packed("perch-dev"), "perch-dev", (at) =>
      console.log(`perch-dev:\n${tryPerch(["bun", join(at, "perch.js")], version)}`),
    );
    withInstalled(packed("perch-bot-sdk"), "perch-bot-sdk", (at) =>
      run(
        [
          "bun",
          "-e",
          'const { PerchBot } = await import("perch-bot-sdk"); new PerchBot({ url: "http://localhost", token: "t" });',
        ],
        join(at, "..", ".."),
      ),
    );
    console.log("perch-bot-sdk: installs and starts");
  }
  if (image && ref) {
    const ask = IMAGES[image];
    if (!ask) throw new Error(`nothing here knows how to try the ${image} image`);
    console.log(`${ref}:\n${await ask(ref, version)}`);
  }
}
