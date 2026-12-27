import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { onlyPaths } from "../src/routes/git.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.20 (spec §5.1 "git panel: status, stage, AI commit message, branch, push, Open PR"): the
 * routes the panel is made of, against a real git repository on the in-process runner and the fake
 * ACP agent for the message.
 *
 * Pushing and opening a pull request are the same credential path as a clone's and are covered end
 * to end in connections.test.ts against a stand-in GitHub; what is new here is everything that
 * happens before the branch leaves the machine.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let ws = "";
let project = "";
let cookie = "";
const fixture = join(import.meta.dir, "..", "..", "runner", "test", "fixtures", "acp-agent.ts");

beforeAll(async () => {
  booted = await bootTestApp({}, { sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-git-"));
  booted.runners.attach(
    createInProcessRunner({
      projectsDir,
      portsIntervalMs: 0,
      sessions: {
        agents: { fake: { name: "Fake Agent", command: process.execPath, args: [fixture] } },
        defaultAgent: "fake",
      },
    }),
  );
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as unknown };
}

type Status = {
  branch: string | null;
  clean: boolean;
  files: { path: string; index: string; working_tree: string }[];
};

describe("the git panel's routes (task 1.20)", () => {
  test("status, a drafted message, a commit, and a branch", async () => {
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Wren",
        email: `wren-git-${Date.now()}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    const created = (await call("/api/workspaces", {
      method: "POST",
      json: { name: "Git Nest" },
    })) as { body: { id: string } };
    ws = created.body.id;

    const madeProject = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "Repo" },
    })) as { body: { id: string } };
    project = madeProject.body.id;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string; status_message: string | null };
      };
      if (res.body.status === "ready") break;
      if (res.body.status === "error" || Date.now() > deadline) {
        throw new Error(`project ${res.body.status}: ${res.body.status_message}`);
      }
      await Bun.sleep(50);
    }

    // A fresh project is a git repository with nothing to say.
    const clean = (await call(`/api/workspaces/${ws}/projects/${project}/git/status`)) as {
      body: Status;
    };
    expect(clean.body.clean).toBe(true);
    expect(clean.body.files).toEqual([]);

    // Write a file the way the editor does, and it shows up as a change.
    const wrote = await call(`/api/workspaces/${ws}/projects/${project}/fs/write`, {
      method: "PUT",
      json: { path: "notes.md", content: "# Notes\n\nthe first line\n" },
    });
    expect(wrote.status).toBe(200);
    const dirty = (await call(`/api/workspaces/${ws}/projects/${project}/git/status`)) as {
      body: Status;
    };
    expect(dirty.body.clean).toBe(false);
    expect(dirty.body.files.map((f) => f.path)).toContain("notes.md");

    // "Write it for me": the fake agent answers on the project's inline lane.
    const drafted = (await call(`/api/workspaces/${ws}/projects/${project}/git/message`, {
      method: "POST",
      json: {},
    })) as { status: number; body: { message: string; session_id: string } };
    expect(drafted.status).toBe(200);
    expect(drafted.body.message).toMatch(/^feat\(notes\): update notes\.md/);
    // The message comes back as a message: no fences, no preamble.
    expect(drafted.body.message).not.toContain("```");

    // Commit it, as the member rather than the runner's git config.
    const committed = (await call(`/api/workspaces/${ws}/projects/${project}/git/commit`, {
      method: "POST",
      json: { message: drafted.body.message, paths: ["notes.md"] },
    })) as { status: number; body: { commit: string; branch: string } };
    expect(committed.status).toBe(201);
    expect(committed.body.commit).toMatch(/^[0-9a-f]{7,40}$/);

    const after = (await call(`/api/workspaces/${ws}/projects/${project}/git/status`)) as {
      body: Status;
    };
    expect(after.body.clean).toBe(true);

    // Now there is a HEAD, so the diff route shows a later change against it.
    const again = await call(`/api/workspaces/${ws}/projects/${project}/fs/write`, {
      method: "PUT",
      json: { path: "notes.md", content: "# Notes\n\nthe second line\n" },
    });
    expect(again.status).toBe(200);
    const diff = (await call(`/api/workspaces/${ws}/projects/${project}/git/diff?ref=HEAD`)) as {
      body: { diff: string; files: { path: string }[] };
    };
    expect(diff.body.diff).toContain("the second line");
    expect(diff.body.files.map((f) => f.path)).toContain("notes.md");
    const second = (await call(`/api/workspaces/${ws}/projects/${project}/git/commit`, {
      method: "POST",
      json: { message: "chore: second line" },
    })) as { status: number };
    expect(second.status).toBe(201);

    // Nothing to describe is a conflict, not an empty message.
    const nothing = await call(`/api/workspaces/${ws}/projects/${project}/git/message`, {
      method: "POST",
      json: {},
    });
    expect(nothing.status).toBe(409);

    // Branches: the one it is on, and a new one to switch to.
    const branches = (await call(`/api/workspaces/${ws}/projects/${project}/git/branches`)) as {
      body: { current: string | null; branches: string[] };
    };
    expect(branches.body.current).toBe(committed.body.branch);
    const switched = (await call(`/api/workspaces/${ws}/projects/${project}/git/branches`, {
      method: "POST",
      json: { name: "perch/notes", create: true },
    })) as { status: number; body: { current: string | null; created?: boolean } };
    expect(switched.status).toBe(200);
    expect(switched.body.current).toBe("perch/notes");
    const onBranch = (await call(`/api/workspaces/${ws}/projects/${project}/git/status`)) as {
      body: Status;
    };
    expect(onBranch.body.branch).toBe("perch/notes");

    // A push with no remote fails as a git failure, not a hang or a 500.
    const pushed = await call(`/api/workspaces/${ws}/projects/${project}/git/push`, {
      method: "POST",
      json: {},
    });
    expect([409, 502]).toContain(pushed.status);
  }, 120_000);

  test("a planted key stops the commit, and taking it out lets it through (task 2.12)", async () => {
    const planted = `AKIA${"IOSFODNN7QQWERTY"}`;
    const wrote = await call(`/api/workspaces/${ws}/projects/${project}/fs/write`, {
      method: "PUT",
      json: { path: "config.ts", content: `export const key = "${planted}";\n` },
    });
    expect(wrote.status).toBe(200);

    const blocked = (await call(`/api/workspaces/${ws}/projects/${project}/git/commit`, {
      method: "POST",
      json: { message: "feat: add config" },
    })) as {
      status: number;
      body: {
        error: {
          code: string;
          message: string;
          details?: { rule?: string; findings?: { path: string; sample: string }[] };
        };
      };
    };
    // 451: the policy engine's own status (spec §7.8).
    expect(blocked.status).toBe(451);
    expect(blocked.body.error.code).toBe("policy_violation");
    expect(blocked.body.error.details?.rule).toBe("secrets.scan");
    expect(blocked.body.error.details?.findings?.[0]?.path).toBe("config.ts");
    // What the card shows is enough to find it and not enough to use it.
    expect(JSON.stringify(blocked.body)).not.toContain(planted);

    // Nothing was committed: the change is still sitting there.
    const still = (await call(`/api/workspaces/${ws}/projects/${project}/git/status`)) as {
      body: Status;
    };
    expect(still.body.files.map((f) => f.path)).toContain("config.ts");

    // Taking it out lets the same commit through.
    await call(`/api/workspaces/${ws}/projects/${project}/fs/write`, {
      method: "PUT",
      json: { path: "config.ts", content: 'export const key = process.env.AWS_KEY ?? "";\n' },
    });
    const through = (await call(`/api/workspaces/${ws}/projects/${project}/git/commit`, {
      method: "POST",
      json: { message: "feat: add config" },
    })) as { status: number };
    expect(through.status).toBe(201);
  }, 120_000);

  test("a commit of ticked files takes nothing else that is staged, and reads what it takes", async () => {
    const planted = `AKIA${"IOSFODNN7QQWERTY"}`;
    const dir = join(projectsDir, ws, project);
    const git = (...args: string[]) => {
      const out = Bun.spawnSync(["git", ...args], { cwd: dir });
      expect(out.exitCode, out.stderr.toString()).toBe(0);
      return out.stdout.toString().trim();
    };
    const commit = (json: unknown) =>
      call(`/api/workspaces/${ws}/projects/${project}/git/commit`, { method: "POST", json });
    // An agent, or a person in the terminal, staged this earlier.
    mkdirSync(join(dir, "keys"), { recursive: true });
    writeFileSync(join(dir, "keys", "staged.txt"), `${planted}\n`);
    git("add", "keys/staged.txt");
    writeFileSync(join(dir, "notes.md"), "# Notes\n\nthe third line\n");

    const ticked = await commit({ message: "docs: a third line", paths: ["notes.md"] });
    expect(ticked.status, JSON.stringify(ticked.body)).toBe(201);
    expect(git("show", "--name-only", "--format=", "HEAD")).toBe("notes.md");
    expect(git("diff", "--cached", "--name-only")).toBe("keys/staged.txt");

    // The folder it is in names it as well as its own path does, however either is written.
    for (const path of ["keys/staged.txt", "keys", "keys/", "./keys", "."]) {
      const refused = await commit({ message: "chore: keys", paths: [path] });
      expect(refused.status, path).toBe(451);
      expect(JSON.stringify(refused.body)).toContain("keys/staged.txt");
    }
    // However large it is: whoever ticks it means it.
    writeFileSync(join(dir, "large.txt"), `${"a line of it\n".repeat(60_000)}${planted}\n`);
    const large = await commit({ message: "chore: a dump", paths: ["large.txt"] });
    expect(large.status).toBe(451);
    rmSync(join(dir, "large.txt"));
    expect(git("log", "-1", "--format=%s")).toBe("docs: a third line");
    git("rm", "-q", "--cached", "keys/staged.txt");
    rmSync(join(dir, "keys"), { recursive: true });
  }, 60_000);

  test("more than one answer can hold is cut where it is shown, and never where it is committed", async () => {
    const at = `/api/workspaces/${ws}/projects/${project}`;
    const dir = join(projectsDir, ws, project);
    const many = join(dir, "many");
    mkdirSync(many);
    writeFileSync(join(dir, "data.csv"), "1,2,3\n".repeat(800_000));
    writeFileSync(join(dir, "small.md"), "short\n");
    try {
      const diff = (await call(`${at}/git/diff?ref=HEAD`)) as {
        status: number;
        body: { diff: string; files: { path: string }[]; truncated: boolean };
      };
      expect(diff.body.truncated).toBe(true);
      expect(diff.body.diff).toContain("+short");
      expect(diff.body.diff).not.toContain("+1,2,3");
      expect(diff.body.files.map((one) => one.path)).toContain("data.csv");
      const described = (paths: string[]) =>
        call(`${at}/git/message`, { method: "POST", json: { paths } });
      expect(await described(["data.csv"])).toMatchObject({
        status: 409,
        body: { error: { message: "what has changed is too large to describe" } },
      });
      expect((await described(["small.md"])).status).toBe(200);

      for (let i = 0; i <= 10_000; i++) writeFileSync(join(many, `${i}.txt`), "");
      const listed = (await call(`${at}/fs/list?path=many`)) as {
        body: { entries: unknown[]; truncated: boolean };
      };
      expect(listed.body.entries).toHaveLength(10_000);
      expect(listed.body.truncated).toBe(true);
      Bun.spawnSync(["git", "add", "many"], { cwd: dir });
      const status = (await call(`${at}/git/status`)) as {
        body: Status & { truncated: boolean };
      };
      expect(status.body.files).toHaveLength(10_000);
      expect(status.body.truncated).toBe(true);
    } finally {
      Bun.spawnSync(["git", "reset", "-q"], { cwd: dir });
      rmSync(many, { recursive: true });
      for (const name of ["data.csv", "small.md"]) rmSync(join(dir, name));
    }
  }, 60_000);

  test("what is staged before the first commit is read as well", async () => {
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "Unborn" },
    })) as { body: { id: string } };
    const unborn = made.body.id;
    const at = `/api/workspaces/${ws}/projects/${unborn}`;
    const deadline = Date.now() + 30_000;
    while (((await call(at)) as { body: { status: string } }).body.status !== "ready") {
      if (Date.now() > deadline) throw new Error("the project was never ready");
      await Bun.sleep(50);
    }
    const dir = join(projectsDir, ws, unborn);
    writeFileSync(join(dir, "first.ts"), `export const key = "AKIA${"IOSFODNN7QQWERTY"}";\n`);
    expect(Bun.spawnSync(["git", "add", "first.ts"], { cwd: dir }).exitCode).toBe(0);
    for (const json of [{ message: "first" }, { message: "first", paths: ["first.ts"] }]) {
      const refused = await call(`${at}/git/commit`, { method: "POST", json });
      expect(refused.status).toBe(451);
      expect(JSON.stringify(refused.body)).toContain("first.ts");
    }
  }, 60_000);

  test("a commit is read whole, however its files are named, staged or marked (ADR-0227)", async () => {
    const planted = `AKIA${"IOSFODNN7QQWERTY"}`;
    const dir = join(projectsDir, ws, project);
    const git = (...args: string[]) => {
      const out = Bun.spawnSync(["git", ...args], { cwd: dir });
      expect(out.exitCode, out.stderr.toString()).toBe(0);
      return out.stdout.toString().trim();
    };
    const commit = (json: unknown) =>
      call(`/api/workspaces/${ws}/projects/${project}/git/commit`, { method: "POST", json });
    writeFileSync(join(dir, "café.ts"), "export const key = 1;\n");
    writeFileSync(join(dir, "deps.lock"), "one\n");
    writeFileSync(join(dir, ".gitattributes"), "*.lock -diff\n");
    writeFileSync(join(dir, ".gitignore"), "*.env\n");
    expect((await commit({ message: "chore: ready" })).status).toBe(201);
    const head = git("rev-parse", "HEAD");

    const cases: [string, string, () => void][] = [
      ["café.ts", `export const key = "${planted}";\n`, () => {}],
      ["deps.lock", `${planted}\n`, () => {}],
      ["note.txt", `++ ${planted}\n`, () => {}],
      ["local.env", `KEY=${planted}\n`, () => git("add", "-f", "local.env")],
    ];
    for (const [path, content, then] of cases) {
      writeFileSync(join(dir, path), content);
      then();
      for (const json of [{ message: "x" }, { message: "x", paths: [path] }]) {
        const refused = await commit(json);
        expect(refused.status, `${path} ${JSON.stringify(json)}`).toBe(451);
        expect(JSON.stringify(refused.body)).toContain(path);
      }
      git("reset", "-q", "--hard");
      git("clean", "-fdxq");
    }
    expect(git("rev-parse", "HEAD")).toBe(head);
  }, 60_000);

  test("an admin lets one refused thing past, and the audit log says why (ADR-0227)", async () => {
    const planted = `AKIA${"IOSFODNN7QQWERTY"}`;
    const at = `/api/workspaces/${ws}/projects/${project}`;
    const dir = join(projectsDir, ws, project);
    const email = `mel-git-${Date.now()}@perch.test`;
    const owner = cookie;
    const invite = (await call(`/api/workspaces/${ws}/invites`, {
      method: "POST",
      json: { email, role: "member" },
    })) as { body: { accept_url: string } };
    const signedUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ name: "Mel", email, password: "correct horse battery staple" }),
    });
    const member = cookiesFrom(signedUp);
    const as = async (who: string, path: string, json: unknown, method = "POST") => {
      cookie = who;
      try {
        return (await call(path, { method, json })) as {
          status: number;
          body: { error?: { details?: { change?: string; branch?: string } } };
        };
      } finally {
        cookie = owner;
      }
    };
    await as(member, `/api/invites/${invite.body.accept_url.split("/invite/")[1]}/accept`, {});

    writeFileSync(join(dir, "docs.md"), `The provider's own sample is ${planted}.\n`);
    const refused = await as(member, `${at}/git/commit`, { message: "docs: sample" });
    expect(refused.status).toBe(451);
    const change = refused.body.error?.details?.change;
    const override = { reason: "the provider's own published sample", change };
    const past = { message: "docs: sample", override };
    expect((await as(member, `${at}/git/commit`, past)).status).toBe(403);
    // Only what was refused, and seen: with something else in it, it is another change.
    writeFileSync(join(dir, "more.md"), `And ${planted} again.\n`);
    expect((await as(owner, `${at}/git/commit`, past)).status).toBe(451);
    rmSync(join(dir, "more.md"));
    expect((await as(owner, `${at}/git/commit`, past)).status).toBe(201);

    await as(
      owner,
      `/api/workspaces/${ws}/policy`,
      { yaml: "git: { protectedBranches: ['**'] }" },
      "PUT",
    );
    const reason = "the release cannot wait";
    const held = await as(owner, `${at}/git/push`, {});
    expect(held.status).toBe(451);
    expect(held.body.error?.details?.branch).toBe(
      Bun.spawnSync(["git", "branch", "--show-current"], { cwd: dir }).stdout.toString().trim(),
    );
    expect((await as(member, `${at}/git/push`, { override: { reason } })).status).toBe(403);
    // Past the policy, and as far as git, which has nowhere to push to.
    expect((await as(owner, `${at}/git/push`, { override: { reason } })).status).not.toBe(451);
    await as(owner, `/api/workspaces/${ws}/policy`, { yaml: "" }, "PUT");

    const log = JSON.stringify(
      (await call(`/api/workspaces/${ws}/audit?action=policy.overridden`)).body,
    );
    for (const said of [override.reason, reason, "secrets.scan", "git.protectedBranches"]) {
      expect(log).toContain(said);
    }
    expect(log).not.toContain(planted);
  }, 60_000);

  test("only the chosen files are described", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-one",
      "+ONE",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1 +1 @@",
      "-two",
      "+TWO",
      "",
    ].join("\n");
    const files = [{ path: "a.ts" }, { path: "b.ts" }];
    const only = onlyPaths(diff, files, new Set(["b.ts"]));
    expect(only).toContain("b/b.ts");
    expect(only).not.toContain("b/a.ts");
    // Everything selected is the diff itself, untouched.
    expect(onlyPaths(diff, files, new Set(["a.ts", "b.ts"]))).toBe(diff);
  });
});
