import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects, schema } from "@perch/db";
import { echoScript, FakeEngine } from "@perch/engines";
import type { BusEvent, RunnerLink } from "@perch/events";
import { connectRunner, createInProcessRunner, type RunnerClient } from "@perch/runner";
import { DrizzleQueryError, eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { updateProject } from "../src/repos/projects.ts";
import { removalsOwed } from "../src/repos/removals.ts";
import { findHostedRunner, updateRunner } from "../src/repos/runners.ts";
import { projectDeps } from "../src/routes/projects.ts";
import { HostedRunners } from "../src/runners/hosted.ts";
import { RunnerRegistry } from "../src/runners/registry.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { decryptDeployKey } from "../src/services/deploy-keys.ts";
import {
  createProject,
  projectRunnerLink,
  resetInterruptedSetups,
} from "../src/services/projects.ts";
import { createRunner, mintRunnerToken, removeRunner } from "../src/services/runners.ts";
import { SUPERVISOR_QUEUE } from "../src/supervisor/queue.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.4 (spec §5.1): projects are created empty, for uploads, or by cloning over HTTPS with a
 * token (through git's credential helper, the token never stored) or SSH with the workspace deploy
 * key; the directory is set up on a runner (the in-process one here) and the row follows with
 * status, head, the validated .perch/project.json (defaults applied) and the parsed devcontainer.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
const events: BusEvent[] = [];
const tmpDirs: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

const TOKEN = "ghp_SecretToken_1234567890";

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

async function call(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown; form?: FormData } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { cookie, origin: base };
  if (init.json !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.form ?? (init.json === undefined ? undefined : JSON.stringify(init.json)),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

type ProjectRow = {
  id: string;
  key: string;
  name: string;
  source: string;
  status: string;
  status_message: string | null;
  repo_url: string | null;
  default_branch: string;
  default_engine: string;
  runner_id: string | null;
  head: string | null;
  config: Record<string, unknown>;
  config_error: string | null;
  devcontainer: Record<string, unknown> | null;
};

async function waitForStatus(
  ws: string,
  id: string,
  cookie: string,
  statuses: string[],
  ms = 30_000,
): Promise<ProjectRow> {
  const deadline = Date.now() + ms;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/projects/${id}`, cookie)) as {
      status: number;
      body: ProjectRow;
    };
    expect(res.status).toBe(200);
    if (statuses.includes(res.body.status)) return res.body;
    if (Date.now() > deadline)
      throw new Error(`still ${res.body.status}: ${res.body.status_message}`);
    await Bun.sleep(50);
  }
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@x",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@x",
    },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
}

/** A repository to clone: config, a JSONC devcontainer with a postCreateCommand, one commit. */
async function fixtureRepo(files: Record<string, string>): Promise<string> {
  const work = tmp("perch-fixture-");
  git(work, "init", "--initial-branch", "trunk");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, "add", ".");
  git(work, "commit", "-m", "initial");
  const bare = join(tmp("perch-bare-"), "repo.git");
  git(work, "clone", "--bare", work, bare);
  git(bare, "update-server-info");
  return bare;
}

/**
 * git's dumb HTTP protocol over a bare repository (info/refs and objects as static files), with an
 * optional Basic-auth gate: enough to prove the token reaches git through the credential helper.
 */
function serveRepo(bare: string, auth?: { username: string; password: string }): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (auth) {
        const expected = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
        if (req.headers.get("authorization") !== expected) {
          return new Response("auth required", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="perch tests"' },
          });
        }
      }
      const pathname = new URL(req.url).pathname.replace(/^\/repo\.git\/?/, "");
      const file = join(bare, pathname);
      if (
        !pathname ||
        !existsSync(file) ||
        (Bun.file(file).size === 0 && !pathname.endsWith("HEAD"))
      ) {
        return new Response("not found", { status: 404 });
      }
      return new Response(Bun.file(file), { headers: { "content-type": "text/plain" } });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/repo.git`;
}

const GOOD_FILES = {
  "README.md": "# hello\n",
  ".perch/project.json": JSON.stringify({ engine: "hermes", run: { test: "bun test" } }),
  ".devcontainer/devcontainer.json": `{
  // comments are fine in devcontainer.json
  "name": "hello",
  "postCreateCommand": "echo created > created.txt",
  // Nothing Perch does anything with, so nothing it keeps.
  "remoteEnv": { "TOKEN": "not-for-the-record" },
}
`,
};

beforeAll(async () => {
  booted = await bootTestApp({});
  projectsDir = tmp("perch-projects-");
  booted.runners.attach(createInProcessRunner({ projectsDir }));
  booted.bus.subscribe("*", (event) => {
    if (event.type.startsWith("project.") || event.type === "workspace.updated") events.push(event);
  });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  for (const server of servers) server.stop(true);
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

async function workspaceFor(cookie: string): Promise<string> {
  const created = (await call("/api/workspaces", cookie, {
    method: "POST",
    json: { name: `Nest ${Math.random().toString(36).slice(2, 8)}` },
  })) as { status: number; body: { id: string } };
  expect(created.status).toBe(201);
  return created.body.id;
}

describe("projects api (task 1.4)", () => {
  test("an empty project: a fresh repository on the requested branch, events, and the key from the name", async () => {
    const owner = await signUp("Olive", "olive-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const created = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Nest App", default_branch: "develop" },
    })) as { status: number; body: ProjectRow };
    expect(created.status).toBe(201);
    expect(created.body.key).toBe("nest-app");
    expect(created.body.source).toBe("empty");
    expect(["pending", "setting_up", "ready"]).toContain(created.body.status);

    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    expect(ready.status).toBe("ready");
    expect(ready.default_branch).toBe("develop");
    expect(ready.head).toBeNull();
    expect(ready.status_message).toBeNull();
    expect(existsSync(join(projectsDir, ws, ready.id, ".git"))).toBe(true);

    const list = (await call(`/api/workspaces/${ws}/projects`, owner.cookie)) as {
      body: { projects: ProjectRow[] };
    };
    expect(list.body.projects.map((p) => p.id)).toEqual([ready.id]);
    const mine = events.filter((e) => (e.payload as { projectId?: string }).projectId === ready.id);
    expect(mine.map((e) => e.type)).toEqual([
      "project.created",
      "project.updated",
      "project.updated",
    ]);

    // The same key again conflicts; a bad key is rejected.
    const dup = await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Other", key: "nest-app" },
    });
    expect(dup.status).toBe(409);
    const bad = await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Other", key: "-nope" },
    });
    expect(bad.status).toBe(422);
  }, 60_000);

  test("a clone with a token: files, validated config with defaults applied, devcontainer honored", async () => {
    const owner = await signUp("Clara", "clara-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const bare = await fixtureRepo(GOOD_FILES);
    const url = serveRepo(bare, { username: "x-access-token", password: TOKEN });

    const created = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
      method: "POST",
      json: { name: "Hello", repo_url: url, auth: { kind: "token", token: TOKEN } },
    })) as { status: number; body: ProjectRow };
    expect(created.status).toBe(201);
    expect(created.body.source).toBe("clone");
    expect(created.body.repo_url).toBe(url);

    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    expect(ready.status_message).toBeNull();
    expect(ready.status).toBe("ready");
    expect(ready.head).toMatch(/^[0-9a-f]{40}$/);
    expect(ready.default_branch).toBe("trunk");
    expect(ready.config).toEqual({ engine: "hermes", run: { test: "bun test" } });
    expect(ready.default_engine).toBe("hermes");
    expect(ready.config_error).toBeNull();
    // Only what Perch uses of it is kept: everyone in the workspace reads this record (ADR-0200).
    expect(ready.devcontainer).toEqual({
      name: "hello",
      postCreateCommand: "echo created > created.txt",
    });
    const dir = join(projectsDir, ws, ready.id);
    expect(readFileSync(join(dir, "README.md"), "utf8").replace(/\r\n/g, "\n")).toBe("# hello\n");
    expect(readFileSync(join(dir, "created.txt"), "utf8").trim()).toBe("created");

    // Nor is what an older Perch stored of it handed out.
    await updateProject(booted.db.db, ready.id, {
      devcontainer: { name: "hello", login: "somebodys-own", postCreateCommand: { a: "b" } },
    });
    const old = (await call(`/api/workspaces/${ws}/projects/${ready.id}`, owner.cookie)) as {
      body: ProjectRow;
    };
    expect(old.body.devcontainer).toEqual({ name: "hello" });

    // The token is nowhere: not in the row, not in any event, not in the clone's remote URL.
    expect(JSON.stringify(ready)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).not.toContain(TOKEN);
  }, 60_000);

  test("a clone that git refuses ends in error with a scrubbed message; a bad config is reported", async () => {
    const owner = await signUp("Dana", "dana-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const bare = await fixtureRepo(GOOD_FILES);
    const url = serveRepo(bare, { username: "x-access-token", password: TOKEN });

    const denied = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
      method: "POST",
      json: { name: "Denied", repo_url: url },
    })) as { body: ProjectRow };
    const failed = await waitForStatus(ws, denied.body.id, owner.cookie, ["ready", "error"]);
    expect(failed.status).toBe("error");
    expect(failed.status_message).toMatch(/git clone failed/);
    expect(existsSync(join(projectsDir, ws, failed.id))).toBe(false);

    const badConfig = await fixtureRepo({
      "README.md": "x",
      ".perch/project.json": JSON.stringify({ engine: "nope" }),
    });
    const created = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
      method: "POST",
      json: { name: "Bad config", repo_url: serveRepo(badConfig) },
    })) as { body: ProjectRow };
    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    expect(ready.status).toBe("ready");
    expect(ready.config).toEqual({});
    expect(ready.config_error).toMatch(/project\.json: engine/);
    expect(ready.default_engine).toBe("opencode");
  }, 60_000);

  test("repo_url validation: embedded credentials, local paths, and file URLs are refused", async () => {
    const owner = await signUp("Eve", "eve-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    for (const repo_url of [
      "https://user:tok@github.com/o/r.git",
      "file:///etc",
      "/srv/repo",
      "ftp://x/y",
      "not a url",
    ]) {
      const res = await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
        method: "POST",
        json: { name: "X", repo_url },
      });
      expect(res.status, repo_url).toBe(422);
    }
    for (const repo_url of ["git@github.com:o/r.git", "ssh://git@github.com/o/r.git"]) {
      const res = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
        method: "POST",
        json: { name: `ok ${repo_url.length}`, repo_url, auth: { kind: "deploy_key" } },
      })) as { status: number; body: ProjectRow };
      expect(res.status, repo_url).toBe(201);
    }
  }, 60_000);

  test("uploads: files land in the project directory, paths cannot escape, not before ready", async () => {
    const owner = await signUp("Finn", "finn-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const created = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Uploaded", source: "upload" },
    })) as { body: ProjectRow };
    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    expect(ready.status).toBe("ready");
    expect(ready.source).toBe("upload");

    const form = new FormData();
    form.append("file", new File(["hello\n"], "src/a.txt", { type: "text/plain" }));
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "img.png"));
    const uploaded = await call(`/api/workspaces/${ws}/projects/${ready.id}/files`, owner.cookie, {
      method: "POST",
      form,
    });
    expect(uploaded.body).toEqual({ written: 2 });
    const dir = join(projectsDir, ws, ready.id);
    expect(readFileSync(join(dir, "src", "a.txt"), "utf8")).toBe("hello\n");
    expect([...readFileSync(join(dir, "img.png"))]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const escaping = new FormData();
    escaping.append("file", new File(["x"], "../outside.txt"));
    const refused = await call(`/api/workspaces/${ws}/projects/${ready.id}/files`, owner.cookie, {
      method: "POST",
      form: escaping,
    });
    expect(refused.status).toBe(422);
    expect(existsSync(join(projectsDir, ws, "outside.txt"))).toBe(false);
  }, 60_000);

  test("an upload that is refused says which file, and not after it wrote some of the others", async () => {
    const owner = await signUp("Ida", "ida-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const created = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Folder", source: "upload" },
    })) as { body: ProjectRow };
    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    const dir = join(projectsDir, ws, ready.id);
    const before = readFileSync(join(dir, ".git", "config"), "utf8");
    const upload = async (paths: string[]) => {
      const form = new FormData();
      for (const path of paths) form.append("file", new File(["x\n"], path));
      return (await call(`/api/workspaces/${ws}/projects/${ready.id}/files`, owner.cookie, {
        method: "POST",
        form,
      })) as {
        status: number;
        body: { error: { code: string; message: string; details: Record<string, unknown> } };
      };
    };

    // Git's own files are the runner's to refuse; it is known before anything is sent there.
    const refused = await upload(["one.txt", ".git/config", "two.txt"]);
    expect(refused.status).toBe(451);
    expect(refused.body.error.code).toBe("policy_violation");
    expect(refused.body.error.message).toContain(".git/config");
    expect(refused.body.error.details).toMatchObject({ path: ".git/config", written: 0 });
    expect(existsSync(join(dir, "one.txt"))).toBe(false);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(before);

    // What only the runner can know comes back as what it is, with the file and how far it got.
    mkdirSync(join(dir, "taken"));
    const events: string[] = [];
    booted.bus.subscribe("project.updated", (e) => {
      if (e.payload.projectId === ready.id) events.push((e.payload.changes ?? []).join(","));
    });
    const half = await upload(["one.txt", "taken", "two.txt"]);
    expect(half.status).toBe(502);
    expect(half.body.error.code).toBe("upstream_failed");
    expect(half.body.error.message).toStartWith("taken: ");
    expect(half.body.error.details).toMatchObject({ path: "taken", written: 1 });
    expect(existsSync(join(dir, "one.txt"))).toBe(true);
    // The one that landed is in the project, so whoever looks at its files hears of it.
    expect(events).toEqual(["files"]);
  }, 60_000);

  test("the deploy key: minted once, readable by members, rotated by admins, used for ssh clones", async () => {
    const owner = await signUp("Gus", "gus-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const first = (await call(`/api/workspaces/${ws}/deploy-key`, owner.cookie)) as {
      status: number;
      body: { public_key: string; fingerprint: string };
    };
    expect(first.status).toBe(200);
    expect(first.body.public_key).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ perch-/);
    expect(first.body.fingerprint).toMatch(/^SHA256:/);
    const again = (await call(`/api/workspaces/${ws}/deploy-key`, owner.cookie)) as {
      body: { fingerprint: string };
    };
    expect(again.body.fingerprint).toBe(first.body.fingerprint);

    // A member reads it but cannot rotate it.
    const member = await signUp("Hal", "hal-projects@perch.test");
    const invited = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "hal-projects@perch.test", role: "member" },
    })) as { status: number; body: { accept_url: string } };
    expect(invited.status).toBe(201);
    const token = invited.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, member.cookie, { method: "POST" })).status,
    ).toBe(200);
    expect((await call(`/api/workspaces/${ws}/deploy-key`, member.cookie)).status).toBe(200);
    expect(
      (await call(`/api/workspaces/${ws}/deploy-key/rotate`, member.cookie, { method: "POST" }))
        .status,
    ).toBe(403);

    const rotated = (await call(`/api/workspaces/${ws}/deploy-key/rotate`, owner.cookie, {
      method: "POST",
    })) as { status: number; body: { fingerprint: string } };
    expect(rotated.status).toBe(200);
    expect(rotated.body.fingerprint).not.toBe(first.body.fingerprint);

    // An ssh clone hands the runner the private key (a stand-in runner captures the request).
    const privateKey = await decryptDeployKey(projectDeps(booted), ws);
    expect(privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
    const calls: { method: string; params: unknown }[] = [];
    const stub: RunnerLink = {
      id: "0190f2d0-0000-7000-8000-00000000f00d",
      info: { name: "stub", kind: "hosted", capabilities: {}, versions: {} },
      async call(method, params) {
        calls.push({ method, params });
        return {
          path: "/x",
          defaultBranch: "main",
          head: "0123456789012345678901234567890123456789",
          config: null,
          devcontainer: null,
        };
      },
      onNotification: () => () => {},
      close: async () => {},
    };
    booted.runners.attach(stub, { workspaceId: ws });
    try {
      const created = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
        method: "POST",
        json: {
          name: "Over ssh",
          repo_url: "git@github.com:o/r.git",
          auth: { kind: "deploy_key" },
        },
      })) as { body: ProjectRow };
      const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
      expect(ready.status).toBe("ready");
      expect(ready.head).toBe("0123456789012345678901234567890123456789");
      const setup = calls.find((c) => c.method === "project.setup");
      expect(setup?.params).toMatchObject({
        source: { kind: "clone", url: "git@github.com:o/r.git", auth: { kind: "ssh", privateKey } },
      });
    } finally {
      await booted.runners.detach(stub.id);
    }
  }, 60_000);

  test("delete removes the directory and the row; other workspaces see nothing", async () => {
    const owner = await signUp("Ivy", "ivy-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const created = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Gone" },
    })) as { body: ProjectRow };
    const ready = await waitForStatus(ws, created.body.id, owner.cookie, ["ready", "error"]);
    const dir = join(projectsDir, ws, ready.id);
    expect(existsSync(dir)).toBe(true);

    const other = await signUp("Jo", "jo-projects@perch.test");
    const otherWs = await workspaceFor(other.cookie);
    expect(
      (await call(`/api/workspaces/${otherWs}/projects/${ready.id}`, other.cookie)).status,
    ).toBe(404);
    expect((await call(`/api/workspaces/${ws}/projects`, other.cookie)).status).toBe(404);

    const deleted = await call(`/api/workspaces/${ws}/projects/${ready.id}`, owner.cookie, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect((await call(`/api/workspaces/${ws}/projects/${ready.id}`, owner.cookie)).status).toBe(
      404,
    );
    expect(events.some((e) => e.type === "project.deleted")).toBe(true);
  }, 60_000);

  // The command is a POSIX shell's.
  test.skipIf(process.platform === "win32")(
    "a project deleted while it is being set up leaves nothing behind (ADR-0205)",
    async () => {
      const { cookie, id: userId } = await signUp("Hasty", "hasty-projects@perch.test");
      const ws = await workspaceFor(cookie);
      const started = join(tmp("perch-setup-"), "started");
      // A command that writes to where it was started for some time after that has been removed.
      const script = `d="$PWD"; touch '${started}'; sleep 1; mkdir -p "$d/node_modules"; touch "$d/node_modules/late"`;
      const bare = await fixtureRepo({
        ".devcontainer/devcontainer.json": JSON.stringify({ postCreateCommand: script }),
      });
      const { project, setup } = await createProject(projectDeps(booted), {
        workspaceId: ws,
        name: "Hasty",
        source: { kind: "clone", repoUrl: serveRepo(bare) },
        userId,
        by: { actor: { type: "user", id: userId }, meta: { requestId: "test" } },
      });
      const deadline = Date.now() + 30_000;
      while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20);
      const deleted = await call(`/api/workspaces/${ws}/projects/${project.id}`, cookie, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(204);
      await setup;
      expect(existsSync(join(projectsDir, ws, project.id))).toBe(false);
    },
    60_000,
  );

  test("a project whose setup a restart interrupted is marked error at boot, not left pending (ADR-0165)", async () => {
    const owner = await signUp("Ines", "ines-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const made = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name: "Interrupted", source: "empty" },
    })) as { status: number; body: { id: string } };
    expect(made.status).toBe(201);
    await waitForStatus(ws, made.body.id, owner.cookie, ["ready", "error"]);
    // As a restart would find it: the row says setting_up and no process is setting it up.
    await booted.db.db
      .update(projects)
      .set({ status: "setting_up", statusMessage: null })
      .where(eq(projects.id, made.body.id));
    expect(await resetInterruptedSetups(booted.db.db)).toBe(1);
    const row = (await call(`/api/workspaces/${ws}/projects/${made.body.id}`, owner.cookie)) as {
      body: { status: string; status_message: string | null };
    };
    expect(row.body.status).toBe("error");
    expect(row.body.status_message).toContain("interrupted");
    expect(await resetInterruptedSetups(booted.db.db)).toBe(0);
  });

  test("a setup that fell over a query says why, and not what the query was given", async () => {
    const owner = await signUp("Quin", "quin-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const registry = new RunnerRegistry(booted.bus);
    registry.attach({
      id: "falls-over",
      info: { name: "falls-over", kind: "local", capabilities: {}, versions: {} },
      call: async () => {
        throw new DrizzleQueryError(
          'update "projects" set "clone_url" = $1',
          [TOKEN],
          new Error('invalid input syntax for type uuid: "ghp_SecretToken_1234567890"'),
        );
      },
      onNotification: () => () => {},
      close: async () => {},
    });
    const { setup } = await createProject(
      { ...projectDeps(booted), registry },
      {
        workspaceId: ws,
        userId: owner.id,
        name: "Fell over",
        source: { kind: "empty" },
        by: { actor: { type: "user", id: owner.id }, meta: {} },
      },
    );
    const row = await setup;
    expect(row.status).toBe("error");
    expect(row.statusMessage).toContain("invalid input syntax for type uuid: a value");
    expect(row.statusMessage).not.toContain(TOKEN);
  });

  test("a project goes to the workspace's runner, and to a machine of one's own only when that is chosen (ADR-0205)", async () => {
    const owner = await signUp("Lea", "lea-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const root = tmp("perch-laptop-");
    const connected = (await call(`/api/workspaces/${ws}/runners/connect`, owner.cookie, {
      method: "POST",
      json: { name: "Lea's laptop" },
    })) as { body: { token: string; runner: { id: string } } };
    const laptop = connected.body.runner.id;
    const make = (cookie: string, json: Record<string, unknown>) =>
      call(`/api/workspaces/${ws}/projects`, cookie, { method: "POST", json });

    // Not there: said at once, and nothing is made that could only fail.
    const early = await make(owner.cookie, { name: "Early", runner_id: laptop });
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toContain("Lea's laptop is offline");

    const client = connectRunner({
      apiUrl: base,
      token: connected.body.token,
      name: "Lea's laptop",
      kind: "local",
      reconnect: false,
      portsIntervalMs: 0,
      handlerOptions: { projects: { root } },
    });
    try {
      await client.registered();
      // The laptop is the only runner with this workspace's name on it, and not the workspace's.
      const plain = (await make(owner.cookie, { name: "Plain" })) as { body: ProjectRow };
      const there = await waitForStatus(ws, plain.body.id, owner.cookie, ["ready", "error"]);
      expect(there).toMatchObject({ status: "ready", runner_id: null });
      expect(existsSync(join(projectsDir, ws, there.id))).toBe(true);

      const chosen = (await make(owner.cookie, { name: "Chosen", runner_id: laptop })) as {
        body: ProjectRow;
      };
      const here = await waitForStatus(ws, chosen.body.id, owner.cookie, ["ready", "error"]);
      expect(here).toMatchObject({ status: "ready", runner_id: laptop });
      expect(existsSync(join(root, ws, here.id))).toBe(true);

      // Somebody else's machine is nobody's to choose.
      const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
        method: "POST",
        json: { email: "max-projects@perch.test", role: "member" },
      })) as { body: { accept_url: string } };
      const max = await signUp("Max", "max-projects@perch.test");
      const code = invite.body.accept_url.split("/invite/")[1] ?? "";
      await call(`/api/invites/${code}/accept`, max.cookie, { method: "POST" });
      expect((await make(max.cookie, { name: "Max's", runner_id: laptop })).status).toBe(404);
      expect((await make(max.cookie, { name: "No such", runner_id: ws })).status).toBe(404);

      // And a project on it is there or not: when the laptop is away the answer says where the files
      // are, and the runner that is there is not asked for them.
      await client.close();
      const until = Date.now() + 5_000;
      while (booted.runners.get(laptop) && Date.now() < until) await Bun.sleep(10);
      const away = await call(`/api/workspaces/${ws}/projects/${here.id}/fs/list`, owner.cookie);
      expect(away.status).toBe(409);
      expect(JSON.stringify(away.body)).toContain("its files are on Lea's laptop");
      const names = (await call(`/api/workspaces/${ws}/projects`, owner.cookie)) as {
        body: { projects: { name: string }[] };
      };
      expect(names.body.projects.map((one) => one.name).sort()).toEqual(["Chosen", "Plain"]);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("without a runner, and with no supervisor to ask for one, the project fails", async () => {
    const owner = await signUp("Kim", "kim-projects@perch.test");
    const ws = await workspaceFor(owner.cookie);
    const inprocess = booted.runners.list().find((r) => r.workspaceId === null);
    expect(inprocess).toBeDefined();
    if (!inprocess) return;
    const link = inprocess.link;
    booted.runners.detach(link.id);
    try {
      const { project, setup } = await createProject(
        projectDeps(booted),
        {
          workspaceId: ws,
          name: "Nowhere",
          source: { kind: "empty" },
          userId: owner.id,
          by: { actor: { type: "user", id: owner.id }, meta: { requestId: "test" } },
        },
        { runnerWaitMs: 100 },
      );
      expect(project.status).toBe("pending");
      const failed = await setup;
      expect(failed.status).toBe("error");
      expect(failed.statusMessage).toMatch(/no runner/);
    } finally {
      booted.runners.attach(link);
    }
  }, 60_000);
});

describe("projects of an instance whose runners are containers (ADR-0205)", () => {
  let team: Booted;
  let server: RunningServer;
  let laptops = "";
  let owner: { cookie: string; id: string };
  const said: BusEvent[] = [];
  const clients: RunnerClient[] = [];

  // The helpers above talk to `base`: this instance's, for as long as these tests run.
  beforeAll(async () => {
    team = await bootTestApp(
      { PERCH_RUNNER_MODE: "docker" },
      { engines: [new FakeEngine({ script: echoScript })] },
    );
    team.bus.subscribe("runner.starting", (event) => {
      said.push(event);
    });
    server = serve(team, { port: 0, hostname: "127.0.0.1" });
    laptops = base;
    base = server.url;
    owner = await signUp("Tea", "tea-projects@perch.test");
  }, 60_000);

  afterAll(async () => {
    base = laptops;
    for (const client of clients) await client.close();
    await server.stop();
  });

  /** What the supervisor does when it is asked: the workspace's runner, on the same files as before. */
  async function hostedRunner(
    ws: string,
    root: string,
  ): Promise<{ id: string; stop(): Promise<void> }> {
    const row =
      (await findHostedRunner(team.db.db, ws)) ??
      (await createRunner(team.db.db, { workspaceId: ws, kind: "hosted", name: "hosted" }));
    return connect(row.id, "hosted", root);
  }

  async function connect(id: string, kind: "hosted" | "local", root: string) {
    const { token } = await mintRunnerToken(team.db.db, id);
    const client = connectRunner({
      apiUrl: base,
      token,
      kind,
      name: kind,
      reconnect: false,
      portsIntervalMs: 0,
      previewHost: null,
      handlerOptions: { projects: { root } },
    });
    clients.push(client);
    await client.registered();
    return {
      id,
      async stop() {
        await client.close();
        const until = Date.now() + 5_000;
        while (team.runners.get(id) && Date.now() < until) await Bun.sleep(10);
      },
    };
  }

  const jobsFor = async (ws: string) =>
    (
      await team.db.db.select().from(schema.jobs).where(eq(schema.jobs.queue, SUPERVISOR_QUEUE))
    ).filter((job) => job.payload.workspaceId === ws);

  async function until(done: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error("timed out");
      await Bun.sleep(20);
    }
  }

  async function readyProject(ws: string, name: string): Promise<ProjectRow> {
    const made = (await call(`/api/workspaces/${ws}/projects`, owner.cookie, {
      method: "POST",
      json: { name },
    })) as { body: ProjectRow };
    const row = await waitForStatus(ws, made.body.id, owner.cookie, ["ready", "error"]);
    expect(row.status_message).toBeNull();
    expect(row.status).toBe("ready");
    return row;
  }

  const setUp = (ws: string, name: string, runnerWaitMs: number) =>
    createProject(
      projectDeps(team),
      {
        workspaceId: ws,
        name,
        source: { kind: "empty" },
        userId: owner.id,
        by: { actor: { type: "user", id: owner.id }, meta: { requestId: "test" } },
      },
      { runnerWaitMs },
    );

  test("a runner that has been stopped is started by whatever needs it, which waits for it", async () => {
    const ws = await workspaceFor(owner.cookie);
    const root = tmp("perch-hosted-");
    const first = await hostedRunner(ws, root);
    const project = await readyProject(ws, "Overnight");
    expect(project.runner_id).toBe(first.id);
    const session = (await call(
      `/api/workspaces/${ws}/projects/${project.id}/sessions`,
      owner.cookie,
      { method: "POST", json: { engine: "fake" } },
    )) as { status: number; body: { id: string } };
    expect(session.status).toBe(201);
    await first.stop();
    said.length = 0;

    // In the morning: the file tree, a search and a turn, all at once, and one job for the lot.
    const files = call(`/api/workspaces/${ws}/projects/${project.id}/fs/list`, owner.cookie);
    const turn = call(`/api/sessions/${session.body.id}/turns`, owner.cookie, {
      method: "POST",
      json: { text: "good morning" },
    });
    await until(async () => (await jobsFor(ws)).length > 0);
    await Bun.sleep(300);
    expect(await jobsFor(ws)).toHaveLength(1);
    expect(said.map((event) => event.payload)).toEqual([
      { workspaceId: ws, runnerId: first.id, state: "starting" },
    ]);
    // And the Environments page says that it is on its way.
    const listed = (await call(`/api/workspaces/${ws}/runners`, owner.cookie)) as {
      body: { runners: { status: string; connected: boolean }[] };
    };
    expect(listed.body.runners).toMatchObject([{ status: "starting", connected: false }]);

    await hostedRunner(ws, root);
    expect((await files).status).toBe(200);
    expect((await turn).status).toBe(202);
    await until(async () => {
      const now = (await call(`/api/sessions/${session.body.id}`, owner.cookie)) as {
        body: { status: string };
      };
      return now.body.status === "idle";
    });
  }, 60_000);

  test("looking whose answer a session waits for starts nothing", async () => {
    const ws = await workspaceFor(owner.cookie);
    const runner = await hostedRunner(ws, tmp("perch-hosted-"));
    const project = await readyProject(ws, "Quiet");
    const made = await team.sessions.create({
      project: await rowOf(project.id),
      userId: owner.id,
      engine: "fake",
      by: { actor: { type: "user", id: owner.id }, meta: {} },
    });
    await runner.stop();
    expect(await team.sessions.waitsFor({ ...made, botId: made.id, channelId: made.id })).toBe(
      owner.id,
    );
    expect(await jobsFor(ws)).toEqual([]);
  }, 60_000);

  test("without a runner the supervisor is asked and the project fails after the wait", async () => {
    const ws = await workspaceFor(owner.cookie);
    const { project, setup } = await setUp(ws, "Nowhere", 200);
    expect(project.status).toBe("pending");
    const failed = await setup;
    expect(failed.status).toBe("error");
    expect(failed.statusMessage).toMatch(/no runner/);
    expect((await jobsFor(ws)).map((job) => job.payload)).toEqual([{ workspaceId: ws }]);
  }, 60_000);

  test("a new project waits for the workspace's own runner, whatever else connects meanwhile", async () => {
    const ws = await workspaceFor(owner.cookie);
    const { project, setup } = await setUp(ws, "Morning", 20_000);
    await until(async () => (await jobsFor(ws)).length > 0);
    const waiting = await waitForStatus(ws, project.id, owner.cookie, ["pending"]);
    await until(async () => (await rowOf(project.id)).statusMessage !== null);
    expect((await rowOf(project.id)).statusMessage).toBe("starting the workspace's runner");
    expect(waiting.runner_id).toBeNull();
    // The person's own laptop comes online first. It is a runner of the workspace's too.
    const laptop = await createRunner(team.db.db, {
      workspaceId: ws,
      kind: "local",
      name: "Laptop",
      ownerUserId: owner.id,
    });
    await connect(laptop.id, "local", tmp("perch-laptop-"));
    await Bun.sleep(300);
    expect((await rowOf(project.id)).status).toBe("pending");
    const hosted = await hostedRunner(ws, tmp("perch-hosted-"));
    expect(await setup).toMatchObject({
      status: "ready",
      runnerId: hosted.id,
      statusMessage: null,
    });
  }, 60_000);

  test("a row an api that was killed left online keeps nobody waiting", async () => {
    const ws = await workspaceFor(owner.cookie);
    const row = await createRunner(team.db.db, { workspaceId: ws, kind: "hosted", name: "hosted" });
    await updateRunner(team.db.db, row.id, { status: "online", lastSeenAt: new Date() });
    const { setup } = await setUp(ws, "After a crash", 30_000);
    await until(async () => (await jobsFor(ws)).length > 0);
    await hostedRunner(ws, tmp("perch-hosted-"));
    const back = Date.now();
    expect((await setup).status).toBe("ready");
    expect(Date.now() - back).toBeLessThan(5_000);
  }, 60_000);

  test("while the image is being downloaded a project waits past the limit, and says what for", async () => {
    const ws = await workspaceFor(owner.cookie);
    const row = await createRunner(team.db.db, { workspaceId: ws, kind: "hosted", name: "hosted" });
    await updateRunner(team.db.db, row.id, { status: "pulling" });
    const { project, setup } = await setUp(ws, "First of all", 400);
    // Somebody in another workspace, whose turn with the supervisor has not come: it is the same image.
    const next = await workspaceFor(owner.cookie);
    const second = await setUp(next, "Second", 400);
    let settled = false;
    void Promise.race([setup, second.setup]).then(() => {
      settled = true;
    });
    // Three times the limit, with the supervisor saying all the while that it is at it.
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(200);
      await updateRunner(team.db.db, row.id, { status: "pulling" });
    }
    expect(settled).toBe(false);
    expect((await rowOf(project.id)).statusMessage).toContain("downloading the runner image");
    // A call cannot be held for as long, and says so instead.
    await team.db.db
      .update(projects)
      .set({ status: "ready", runnerId: row.id })
      .where(eq(projects.id, project.id));
    const asked = projectRunnerLink(
      { db: team.db.db, registry: team.runners },
      await rowOf(project.id),
      owner.id,
      { waitMs: 100 },
    );
    await expect(asked).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("its image is being downloaded"),
      details: { reason: "runner_starting", state: "pulling" },
    });
    await hostedRunner(next, tmp("perch-hosted-"));
    expect((await second.setup).status).toBe("ready");
    await hostedRunner(ws, tmp("perch-hosted-"));
    expect((await setup).status).toBe("ready");
  }, 60_000);

  test("one that is running and does not come back is asked for again, to be replaced", async () => {
    const ws = await workspaceFor(owner.cookie);
    const row = await createRunner(team.db.db, { workspaceId: ws, kind: "hosted", name: "hosted" });
    const long = new Date(Date.now() - 60_000);
    await updateRunner(team.db.db, row.id, { containerId: "c1", lastSeenAt: long });
    const { db, bus, queue, log } = team;
    const runners = new HostedRunners(
      { db: db.db, bus, queue, log, mode: "docker" },
      { restartAfterMs: 300, pollMs: 50 },
    );
    expect(await runners.until(ws, async () => null, { waitMs: 900 })).toBeNull();
    expect((await jobsFor(ws)).map((job) => job.payload)).toEqual([
      { workspaceId: ws },
      { workspaceId: ws, restart: true },
    ]);
  }, 30_000);

  test("a project deleted while its runner is away is removed when that runner is back, and by no other", async () => {
    const ws = await workspaceFor(owner.cookie);
    const root = tmp("perch-hosted-");
    const first = await hostedRunner(ws, root);
    const doomed = await readyProject(ws, "Customer code");
    const kept = await readyProject(ws, "Kept");
    const dir = join(root, ws, doomed.id);
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    await first.stop();
    // Another runner that every workspace may use is there all along.
    const asked: string[] = [];
    const other: RunnerLink = {
      id: "elsewhere",
      info: { name: "elsewhere", kind: "local", capabilities: {}, versions: {} },
      call: async (method) => {
        asked.push(method);
        return { removed: false };
      },
      onNotification: () => () => {},
      close: async () => {},
    };
    team.runners.attach(other);
    try {
      const deleted = await call(`/api/workspaces/${ws}/projects/${doomed.id}`, owner.cookie, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(204);
      expect(existsSync(dir)).toBe(true);
      expect(await removalsOwed(team.db.db, "hosted", ws)).toMatchObject([
        { projectId: doomed.id },
      ]);
      // The runner is asked for, so that it does not take somebody's next visit.
      expect(await jobsFor(ws)).toHaveLength(1);
      await hostedRunner(ws, root);
      await until(() => !existsSync(dir));
      await until(async () => (await removalsOwed(team.db.db, "hosted", ws)).length === 0);
      expect(existsSync(join(root, ws, kept.id))).toBe(true);
      expect(asked).toEqual([]);
    } finally {
      await team.runners.detach(other.id);
    }
  }, 60_000);

  test("a hosted runner that is removed leaves its volume, and the next one removes what was deleted there", async () => {
    const ws = await workspaceFor(owner.cookie);
    const root = tmp("perch-hosted-");
    const first = await hostedRunner(ws, root);
    const before = await readyProject(ws, "Deleted before");
    const after = await readyProject(ws, "Deleted after");
    const dirOf = (project: ProjectRow) => join(root, ws, project.id);
    const remove = async (project: ProjectRow) => {
      const path = `/api/workspaces/${ws}/projects/${project.id}`;
      expect((await call(path, owner.cookie, { method: "DELETE" })).status).toBe(204);
    };
    await first.stop();
    await remove(before);
    await removeRunner(team.db.db, team.runners, first.id);
    expect((await rowOf(after.id)).runnerId).toBeNull();
    await remove(after);
    expect([before, after].map((project) => existsSync(dirOf(project)))).toEqual([true, true]);

    // Another workspace's runner has another volume, and is told nothing of it.
    const next = await workspaceFor(owner.cookie);
    await hostedRunner(next, tmp("perch-hosted-"));
    await Bun.sleep(200);
    expect(await removalsOwed(team.db.db, "hosted", ws)).toHaveLength(2);

    await hostedRunner(ws, root);
    await until(() => !existsSync(dirOf(before)) && !existsSync(dirOf(after)));
    await until(async () => (await removalsOwed(team.db.db, "hosted", ws)).length === 0);
  }, 60_000);

  test("a project whose runner was removed is found again on the same files, or said to be gone", async () => {
    const ws = await workspaceFor(owner.cookie);
    const root = tmp("perch-hosted-");
    const first = await hostedRunner(ws, root);
    const project = await readyProject(ws, "Refound");
    // Somebody removes the hosted runner on the Environments page: its row goes, its volume stays.
    await removeRunner(team.db.db, team.runners, first.id);
    await until(() => team.runners.get(first.id) === undefined);
    expect((await rowOf(project.id)).runnerId).toBeNull();
    const second = await hostedRunner(ws, root);
    expect(second.id).not.toBe(first.id);
    const path = `/api/workspaces/${ws}/projects/${project.id}/fs/list`;
    expect((await call(path, owner.cookie)).status).toBe(200);
    expect((await rowOf(project.id)).runnerId).toBe(second.id);

    // One whose files are nowhere here: the answer is that, at once, and not a wait for a runner.
    rmSync(join(root, ws, project.id), { recursive: true });
    await team.db.db.update(projects).set({ runnerId: null }).where(eq(projects.id, project.id));
    const lost = await call(path, owner.cookie);
    expect(lost.status).toBe(409);
    expect(JSON.stringify(lost.body)).toContain("no longer in the workspace");
  }, 60_000);

  async function rowOf(id: string) {
    const [row] = await team.db.db.select().from(projects).where(eq(projects.id, id));
    if (!row) throw new Error("no such project");
    return row;
  }
});
