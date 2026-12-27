import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { ALIVE_FILE, sayAlive } from "../apps/api/src/supervisor/alive.ts";

/**
 * What the images run is what their makers signed (ADR-0168, ADR-0170): no script fetched from
 * the internet is piped into a shell, and a binary downloaded in a Dockerfile is checked against
 * a signature, not only a checksum published beside it.
 */

const root = resolve(import.meta.dir, "..");
const dockerfiles = readdirSync(join(root, "deploy"))
  .filter((name) => name.startsWith("Dockerfile"))
  .map((name) => ({ name, text: readFileSync(join(root, "deploy", name), "utf8") }));

describe("the Dockerfiles", () => {
  test("there are some to check", () => {
    expect(dockerfiles.map((file) => file.name)).toContain("Dockerfile.runner");
  });

  test("no script from the internet is piped into a shell", () => {
    for (const file of dockerfiles) {
      const joined = file.text.replace(/\\\n/g, " ");
      expect(joined, file.name).not.toMatch(/(curl|wget)[^|;&]*\|\s*(ba|z)?sh\b/);
    }
  });

  test("Node's checksums are verified against Node's own release keys, at a pinned commit", () => {
    const runner = dockerfiles.find((file) => file.name === "Dockerfile.runner")?.text ?? "";
    expect(runner).toMatch(/ARG NODE_KEYS_COMMIT=[0-9a-f]{40}\n/);
    expect(runner).toContain("gpgv --keyring");
    expect(runner).toContain("SHASUMS256.txt.asc");
  });

  test("Bun and uv come out of their makers' images, not a download", () => {
    const runner = dockerfiles.find((file) => file.name === "Dockerfile.runner")?.text ?? "";
    expect(runner).toMatch(/FROM oven\/bun:\$\{BUN_VERSION\} AS bun\n/);
    expect(runner).toMatch(/FROM ghcr\.io\/astral-sh\/uv:\$\{UV_VERSION\} AS uv\n/);
    expect(runner).not.toContain("releases/download/bun-v");
    expect(runner).not.toContain("astral-sh/uv/releases/download");
  });

  test("every module Perch's Caddy is built with has a version, and its Alpine is brought up to date", () => {
    const caddy = dockerfiles.find((file) => file.name === "Dockerfile.caddy")?.text ?? "";
    const pinned = /^\S+@v\d+\.\d+\.\d+$/;
    expect(/^ARG CADDY_DNS_MODULE=(.*)$/m.exec(caddy)?.[1]).toMatch(pinned);
    const build = /^RUN xcaddy build (.*)$/m.exec(caddy.replace(/\\\n/g, " "))?.[1] ?? "";
    const given = [...build.matchAll(/--(?:with|replace) (\S+)/g)].map((one) => one[1] ?? "");
    expect(given.length).toBeGreaterThan(0);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a build argument, not JavaScript
    for (const one of given.filter((one) => one !== "${CADDY_DNS_MODULE}")) {
      expect(one).toMatch(pinned);
    }
    expect(caddy.split(/^FROM /m).at(-1)).toContain("RUN apk upgrade --no-cache\n");
  });

  test("Node is root's, not the uid that packed its tarball, which is the image's own user", () => {
    const runner = dockerfiles.find((file) => file.name === "Dockerfile.runner")?.text ?? "";
    expect(runner).toMatch(/tar --no-same-owner -xJf "node-v/);
  });

  test("the runner image runs its agent as root and every member as a uid of their own (ADR-0171)", () => {
    const runner = [...runnerStages()]
      .filter(([name]) => name !== "one")
      .map(([, text]) => text)
      .join("\n");
    // No USER line: the agent is root so that nothing it starts is.
    expect(runner).not.toMatch(/^USER /m);
    expect(runner).toContain("ENV PERCH_RUNNER_ISOLATION=users");
    // simple-git's git goes through the wrapper, and a checkout is the whole workspace's.
    expect(runner).toContain("COPY --chmod=755 deploy/perch-as /usr/local/bin/perch-as");
    expect(runner).toContain("git config --system safe.directory '*'");
    // What the root agent runs is root's: nothing a member or a page runs as uid 1000 can change it.
    expect(runner).not.toMatch(/--chown=perch/);
    expect(runner).not.toMatch(/chown -R perch/);
  });
});

/** Dockerfile.runner's stages by name, in order. */
function runnerStages(): Map<string, string> {
  const text = dockerfiles.find((file) => file.name === "Dockerfile.runner")?.text ?? "";
  return new Map(
    text
      .split(/^(?=FROM )/m)
      .slice(1)
      .map((stage) => [/^FROM \S+ AS (\S+)/.exec(stage)?.[1] ?? "", stage]),
  );
}

describe("Perch in one container (ADR-0195)", () => {
  const stages = runnerStages();
  const one = stages.get("one") ?? "";

  test("a build that names no target is still the runner image", () => {
    expect([...stages.keys()].at(-1)).toBe("full");
    expect(stages.get("full")).toContain(
      'ENTRYPOINT ["bun", "/opt/perch/apps/runner/src/main.ts"]',
    );
  });

  test("it is the runner's own toolchain, and downloads nothing itself", () => {
    expect(one).toStartWith("FROM tools AS one\n");
    expect(stages.get("full")).toStartWith("FROM tools AS full\n");
    expect(stages.get("laptop")).toContain("COPY --from=base /opt/node/bin/node ");
    expect(`${one}${stages.get("laptop")}`).not.toContain("https://");
  });

  test("it runs as uid 1000, and Perch's own code is root's", () => {
    expect(one).toMatch(/^USER perch$/m);
    expect(one).toContain("COPY --from=laptop /prod /opt/perch\n");
    // Its data, and nothing else, is given to that user.
    for (const line of one.match(/chown .*/g) ?? [])
      expect(line).toMatch(/^chown perch:perch( \/data\S*)+/);
    // Nothing kept in the volume is read before Perch's own code is running.
    expect(one).toMatch(/^WORKDIR \/opt\/perch$/m);
    expect(
      one.match(/bun --no-env-file --config=\/dev\/null|"--no-env-file", "--config=\/dev\/null"/g),
    ).toHaveLength(2);
    // The runner's isolation is for a root agent; and only the supervisor sees the Docker socket.
    expect(one).not.toContain("PERCH_RUNNER_ISOLATION");
    expect(one).not.toContain("docker.sock");
  });

  test("its port and its health check are where the entrypoint has Perch listen", () => {
    const paths = readFileSync(join(root, "apps", "cli", "src", "paths.ts"), "utf8");
    const port = /CONTAINER_PORT = (\d+);/.exec(paths)?.[1];
    const previews = /CONTAINER_PREVIEW_PORT = (\d+);/.exec(paths)?.[1];
    expect(one).toContain(`EXPOSE ${port} ${previews}\n`);
    expect(one).toContain(`http://127.0.0.1:${port}/api/health`);
  });

  test("it sets nothing a project's own commands would trip on", () => {
    // They inherit this environment, less PERCH_* (ADR-0160).
    const env = /^ENV (?:.*\\\n)*.*$/m.exec(one)?.[0] ?? "";
    expect(env).toContain("PERCH_DATA_DIR=/data");
    expect(env).not.toMatch(/(^|\s)(NODE_ENV|PORT|HOST)=/);
  });

  test("it carries every file `perch init` imports", () => {
    const init = readFileSync(join(root, "apps", "cli", "src", "commands", "init.ts"), "utf8");
    const files = [...init.matchAll(/from "(?:\.\.\/)+(deploy\/[^"]+)"/g)].map(
      (one) => one[1] ?? "",
    );
    expect(files.length).toBeGreaterThan(0);
    const copied = /^COPY (deploy\/.*) \.\/deploy\/$/m.exec(stages.get("laptop") ?? "")?.[1] ?? "";
    expect(copied.split(" ").sort()).toEqual(files.sort());
  });
});

describe("the compose file", () => {
  type Service = {
    user?: string;
    entrypoint?: string[];
    command?: string[];
    volumes?: string[];
    ports?: string[];
    expose?: string[];
    environment?: Record<string, string>;
    image?: string;
    healthcheck?: { test?: string[]; disable?: boolean };
    stop_grace_period?: string;
  };
  const { services } = parse(readFileSync(join(root, "deploy", "docker-compose.yml"), "utf8")) as {
    services: Record<string, Service>;
  };

  test("the supervisor joins the Docker socket's own group and runs as uid 1000 (ADR-0179)", () => {
    // The image's user cannot open a stock Engine's root:docker 0660 socket, and nobody but the
    // host knows the docker gid, so it is read off the socket when the container starts.
    const supervisor = services.supervisor;
    expect(supervisor?.user).toBe("0:0");
    expect(supervisor?.command).toEqual(["supervisor"]);
    const [shell, flag, script, name] = supervisor?.entrypoint ?? [];
    expect([shell, flag, name]).toEqual(["sh", "-c", "perch"]);
    expect(script).toBe(
      'exec setpriv --reuid=1000 --regid=1000 --groups="$$(stat -c %g /var/run/docker.sock)" -- bun apps/api/src/index.ts "$$@"',
    );
  });

  test("the api has the time it takes to stop in order, in compose as in docs/docker.md", () => {
    const [, seconds] =
      /--stop-timeout (\d+)/.exec(readFileSync(join(root, "docs", "docker.md"), "utf8")) ?? [];
    expect(services.api?.stop_grace_period).toBe(`${seconds}s`);
  });

  test("previews have an origin of their own, from Caddy's port to the api's (ADR-0197)", () => {
    const { api, caddy } = services;
    const address = api?.environment?.PERCH_PREVIEW_URL;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: compose fills this in, not JavaScript
    expect(address).toBe("${PERCH_PREVIEW_URL:-${PERCH_PUBLIC_URL}:8443}");
    // Caddy serves the address the api gives out, on a port the host has.
    expect(caddy?.environment?.PERCH_PREVIEW_URL).toBe(address ?? "");
    expect(caddy?.ports).toContain("8443:8443");
    const listener = String(api?.environment?.PERCH_PREVIEW_PORT);
    expect(api?.expose).toEqual(["3000", listener]);
    for (const name of ["Caddyfile", "Caddyfile.preview"]) {
      const caddyfile = readFileSync(join(root, "deploy", name), "utf8");
      const [, block = ""] = /^\{\$PERCH_PREVIEW_URL\} \{\n([^}]*)^\}/m.exec(caddyfile) ?? [];
      expect(block, name).toContain(`reverse_proxy api:${listener}\n`);
      // And Perch's own site never leads there.
      const [, own = ""] = /^\{\$PERCH_PUBLIC_URL\} \{\n([^}]*)^\}/m.exec(caddyfile) ?? [];
      expect(own, name).toContain("reverse_proxy api:3000\n");
      expect(own, name).not.toContain(listener);
    }
  });

  /** A setting's default in the compose file, for a deployment whose .env does not have it. */
  const byDefault = (setting: string | undefined) => /:-(.*)\}$/.exec(setting ?? "")?.[1] ?? "";

  test("the Ollama and the tunnel of its profiles are where the api looks for them", () => {
    const { api, ollama } = services;
    const at = new URL(byDefault(api?.environment?.PERCH_OLLAMA_URL));
    expect(services[at.hostname]).toBe(ollama as Service);
    expect(ollama?.expose).toContain(at.port);
    // Everything in front of the api that says whose request it passes on.
    const trusted = byDefault(api?.environment?.PERCH_TRUSTED_PROXIES).split(",");
    expect(trusted).toEqual(["caddy", "cloudflared"]);
    for (const name of trusted) expect(Object.keys(services)).toContain(name);
  });

  test("Caddy's image can be another, for the DNS provider that is built into it", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: compose fills this in, not JavaScript
    const published = "${PERCH_CADDY_IMAGE:-ghcr.io/12burb/perch-caddy:${PERCH_IMAGE_TAG:-latest}}";
    expect(services.caddy?.image).toBe(published);
  });

  test("a service that does not run the api is not asked whether the api is well (ADR-0205)", async () => {
    const others = Object.entries(services).filter(
      ([, service]) => service.image?.includes("/perch-api:") && service.command?.[0] !== "api",
    );
    expect(others.map(([name]) => name)).toEqual(["supervisor"]);
    for (const [name, { healthcheck }] of others) {
      // None of its own would be the image's, which asks the api.
      expect(healthcheck, name).toBeDefined();
      expect(JSON.stringify(healthcheck), name).not.toContain("/api/health");
    }
    // It asks how old the file is that the supervisor touches, and its answer follows from that.
    const [shell, script = ""] = services.supervisor?.healthcheck?.test ?? [];
    expect(shell).toBe("CMD-SHELL");
    expect(script).toContain(` ${ALIVE_FILE} `);
    if (process.platform === "win32") return;
    const file = join(mkdtempSync(join(tmpdir(), "perch-alive-")), "alive");
    // As the container's shell gets it: compose reads `$$` as a dollar sign.
    const asked = script.replaceAll("$$", "$").replace(ALIVE_FILE, file);
    const well = () => Bun.spawnSync(["sh", "-c", asked], { stderr: "ignore" }).exitCode === 0;
    expect(well()).toBe(false);
    sayAlive(file);
    for (let i = 0; i < 100 && !existsSync(file); i++) await Bun.sleep(10);
    expect(well()).toBe(true);
    const old = Date.now() / 1_000 - 600;
    utimesSync(file, old, old);
    expect(well()).toBe(false);
  });

  test("nothing else mounts the socket or starts as root on purpose (spec §1.6)", () => {
    for (const [name, service] of Object.entries(services)) {
      if (name === "supervisor") continue;
      expect(service.user, name).toBeUndefined();
      expect(JSON.stringify(service.volumes ?? []), name).not.toContain("docker.sock");
    }
  });
});
