import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { FakeEngine } from "@perch/engines";
import type { ApiToRunnerMethod, RunnerCallOptions, RunnerCallParams } from "@perch/events";
import { createInProcessRunner, type InProcessRunner } from "@perch/runner";
import { eq, like } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { enqueue, getEntry, listQueue, updateEntry } from "../src/repos/merge.ts";
import { findProject } from "../src/repos/projects.ts";
import { sessionsForWorkItem } from "../src/repos/sessions.ts";
import { getWorkItem } from "../src/repos/work.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { MergeQueueService } from "../src/services/merge-queue.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 3.15 (spec §5.7 "merge queue with rebase, conflict detection, 'ask the agent to
 * resolve'"): the acceptance is that three branches merge in sequence and the one whose checks
 * fail is sent back with the failure.
 *
 * The repository is real, the worktrees are real, and the project's checks are a real command run
 * through §7.6's `exec` — so what the queue is holding branches to is what the project says its
 * checks are, not a stub. The three branches are written straight into their worktrees, because
 * what is under test is the landing rather than the agent that wrote them.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let cookie = "";
let ws = "";
let project = "";

const fake = new FakeEngine({ script: () => [{ type: "done" }] });

/** What each agent was asked, by the engine it runs on. */
const told: { engine: string; worktree: string; text: string }[] = [];

/** An agent that writes the file its turn names, commits it, and stops. */
const writer = new FakeEngine({
  id: "writer",
  script: (turn, ctx) => {
    const branch = ctx.params.worktree ?? "";
    told.push({ engine: "writer", worktree: branch, text: turn.text });
    const [file = "", ...body] = turn.text.split("\n");
    if (!/^[\w-]+\.(txt|md)$/.test(file)) return [{ type: "done" }];
    writeFileSync(join(worktree(branch), file), body.join("\n"));
    git(worktree(branch), "add", ".");
    git(worktree(branch), "commit", "-m", `add ${file}`);
    return [{ type: "done" }];
  },
});

/** One that has written half of it when it stops to ask. */
const half = new FakeEngine({
  id: "half",
  script: (_turn, ctx) => {
    const dir = worktree(ctx.params.worktree ?? "");
    writeFileSync(join(dir, "half.txt"), "ok\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "half of it");
    return [
      { type: "permission", id: "half-1", tool: "fs.write", args: { path: "rest.txt" } },
      { type: "done" },
    ];
  },
});

/** What the runner was asked to do, and as whom (A-sm-15: each entry runs as its own requester). */
const asked: { method: string; userId: string | undefined; branch: string | undefined }[] = [];

/** The in-process runner, with every call written down before it is answered. */
function recording(inner: InProcessRunner): InProcessRunner {
  return {
    ...inner,
    call<M extends ApiToRunnerMethod>(
      method: M,
      params: RunnerCallParams<M>,
      options?: RunnerCallOptions,
    ): Promise<unknown> {
      const seen = params as { user_id?: string; branch?: string };
      asked.push({ method, userId: seen.user_id, branch: seen.branch });
      return inner.call(method, params, options);
    },
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Perch",
      GIT_AUTHOR_EMAIL: "perch@perch.test",
      GIT_COMMITTER_NAME: "Perch",
      GIT_COMMITTER_EMAIL: "perch@perch.test",
    },
  });
}

beforeAll(async () => {
  booted = await bootTestApp(
    {},
    { engines: [fake, writer, half], sessions: { silenceMs: 60_000 } },
  );
  projectsDir = mkdtempSync(join(tmpdir(), "perch-queue-"));
  booted.runners.attach(recording(createInProcessRunner({ projectsDir, portsIntervalMs: 0 })));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 120_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(
  path: string,
  init: { method?: string; json?: unknown; as?: string } = {},
): Promise<{ status: number; text: string; body: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie: init.as ?? cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

type Entry = {
  id: string;
  branch: string;
  state: string;
  position: number;
  failure: string | null;
  detail: string | null;
  head: string | null;
};

function checkout(): string {
  return join(projectsDir, ws, project);
}

function worktree(branch: string): string {
  return join(`${checkout()}.worktrees`, branch.replace(/\//g, "-"));
}

async function until(check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("it never happened");
}

async function queue(): Promise<Entry[]> {
  const res = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`)) as {
    body: { entries: Entry[]; checks: string | null };
  };
  return res.body.entries;
}

/** A branch off main with one file on it, written where the queue will look for it. */
function branchWith(branch: string, file: string, body: string): void {
  git(checkout(), "worktree", "add", "-b", branch, worktree(branch), "main");
  writeFileSync(join(worktree(branch), file), body);
  git(worktree(branch), "add", ".");
  git(worktree(branch), "commit", "-m", `add ${file}`);
}

describe("the merge queue (task 3.15)", () => {
  test("a project whose checks are a real command, and three branches to land", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-queue-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Queue" } })) as {
        body: { id: string };
      }
    ).body.id;
    const made = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "the-site", source: "empty", default_branch: "main" },
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    project = made.body.id;
    await until(() => existsSync(join(checkout(), ".git")));
    // And ready: a project still setting up has no runner to answer for it.
    await until(async () => {
      const row = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string };
      };
      return row.body.status === "ready";
    }, 60_000);

    // A first commit, so the branches have something to come off.
    writeFileSync(join(checkout(), "README.md"), "# the site\n");
    git(checkout(), "add", "-A");
    git(checkout(), "commit", "-m", "first");

    // The project's checks: every .txt in the repository must say "ok". A branch that adds one
    // saying anything else is a branch that does not land.
    writeFileSync(
      join(checkout(), "check.sh"),
      '#!/bin/sh\nfor f in *.txt; do [ -f "$f" ] || continue; grep -q "^ok$" "$f" || { echo "$f is not ok"; exit 1; }; done\n',
    );
    mkdirSync(join(checkout(), ".perch"), { recursive: true });
    writeFileSync(
      join(checkout(), ".perch", "project.json"),
      JSON.stringify({ run: { check: "sh check.sh" } }, null, 2),
    );
    git(checkout(), "add", "-A");
    git(checkout(), "commit", "-m", "the checks");
    // Perch re-reads .perch/project.json on request (task 2.18), which is how it learns the command.
    expect(
      (await call(`/api/workspaces/${ws}/projects/${project}/config/reload`, { method: "POST" }))
        .status,
    ).toBe(200);
    const shown = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`)) as {
      body: { checks: string | null };
    };
    expect(shown.body.checks).toBe("sh check.sh");

    branchWith("perch/one", "one.txt", "ok\n");
    branchWith("perch/two", "two.txt", "not ok\n");
    branchWith("perch/three", "three.txt", "ok\n");
  }, 180_000);

  test("the acceptance: three branches land in order, and the one that fails its checks is sent back", async () => {
    for (const branch of ["perch/one", "perch/two", "perch/three"]) {
      const added = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
        method: "POST",
        json: { branch },
      })) as { status: number; text: string; body: Entry };
      expect(added.status, added.text).toBe(201);
    }
    // In the order they were asked for, and each one knows its place.
    expect((await queue()).map((one) => [one.branch, one.position])).toEqual([
      ["perch/one", 1],
      ["perch/two", 2],
      ["perch/three", 3],
    ]);

    await booted.mergeQueue.settled(120_000);
    await until(async () => (await queue()).every((one) => one.state !== "waiting"));
    const done = await queue();
    const byBranch = new Map(done.map((one) => [one.branch, one]));

    // Two landed, in order. The one whose checks failed did not.
    expect(byBranch.get("perch/one")?.state).toBe("landed");
    expect(byBranch.get("perch/two")?.state).toBe("failed");
    expect(byBranch.get("perch/three")?.state).toBe("landed");

    // And it was sent back with the failure: the command, and what it said.
    expect(byBranch.get("perch/two")?.failure).toBe("checks");
    expect(byBranch.get("perch/two")?.detail).toContain("sh check.sh");
    expect(byBranch.get("perch/two")?.detail).toContain("two.txt is not ok");

    // The base really moved, twice, and carries both files and neither of the bad one's.
    git(checkout(), "checkout", "main");
    const files = git(checkout(), "ls-tree", "--name-only", "HEAD");
    expect(files).toContain("one.txt");
    expect(files).toContain("three.txt");
    expect(files).not.toContain("two.txt");
    // Landed means fast-forwarded onto main: the head the entry reported is main's head.
    expect(git(checkout(), "rev-parse", "HEAD").trim()).toBe(
      byBranch.get("perch/three")?.head ?? "",
    );

    // A queue is not a stop sign: the third landed even though the second did not.
    const three = byBranch.get("perch/three");
    expect(three?.position).toBe(3);
    expect(three?.head).toMatch(/^[0-9a-f]{40}$/);
  }, 300_000);

  test("a branch that will not rebase is a conflict, not a crash", async () => {
    // Two branches adding the same file with different words, so the second cannot rebase onto
    // the first. Not a `.txt`: the project's checks are about those, and this is about git.
    for (const [branch, body] of [
      ["perch/left", "left\n"],
      ["perch/right", "right\n"],
    ] as const) {
      branchWith(branch, "same.md", body);
    }
    for (const branch of ["perch/left", "perch/right"]) {
      expect(
        (
          await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
            method: "POST",
            json: { branch },
          })
        ).status,
      ).toBe(201);
    }
    await booted.mergeQueue.settled(120_000);
    await until(async () =>
      (await queue())
        .filter((one) => one.branch.startsWith("perch/le") || one.branch.startsWith("perch/ri"))
        .every((one) => one.state !== "waiting" && one.state !== "landing"),
    );
    const byBranch = new Map((await queue()).map((one) => [one.branch, one]));
    expect(byBranch.get("perch/left")?.state).toBe("landed");
    expect(byBranch.get("perch/right")?.state).toBe("failed");
    expect(byBranch.get("perch/right")?.failure).toBe("conflict");
    expect(byBranch.get("perch/right")?.detail).toMatch(/\S/);

    // The base is whole: a failed rebase left nothing half-applied.
    git(checkout(), "checkout", "main");
    expect(git(checkout(), "status", "--porcelain").trim()).toBe("");
  }, 300_000);

  test("a queue with a long history still shows what is waiting now", async () => {
    const [other] = await booted.db.db
      .insert(schema.projects)
      .values({ workspaceId: ws, name: "Long history", key: "LONG" })
      .returning();
    const quiet = other?.id ?? "";
    for (let one = 0; one < 205; one++) {
      const entry = await enqueue(booted.db.db, {
        workspaceId: ws,
        projectId: quiet,
        branch: `perch/${one}`,
        base: "main",
      });
      if (one < 204) await updateEntry(booted.db.db, entry.id, { state: "landed" });
    }
    const rows = await listQueue(booted.db.db, quiet);
    expect(rows).toHaveLength(200);
    expect(rows.at(-1)).toMatchObject({ branch: "perch/204", state: "waiting" });
    expect(rows.map((row) => row.position)).toEqual(
      rows.map((row) => row.position).sort((a, b) => a - b),
    );
  }, 60_000);

  test("the same branch twice is the place it already had", async () => {
    branchWith("perch/again", "again.txt", "ok\n");
    const first = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
      method: "POST",
      json: { branch: "perch/again" },
    })) as { body: Entry };
    const second = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
      method: "POST",
      json: { branch: "perch/again" },
    })) as { body: Entry };
    // Either the same row, or it already landed between the two calls — never a second place.
    if (second.body.state === "waiting" || second.body.state === "landing") {
      expect(second.body.id).toBe(first.body.id);
    }
    await booted.mergeQueue.settled(120_000);
  }, 180_000);
  test("checks that print what Postgres refuses still leave their result on the entry", async () => {
    const entry = await enqueue(booted.db.db, {
      workspaceId: ws,
      projectId: project,
      branch: "perch/binary",
      base: "main",
    });
    const failed = await updateEntry(booted.db.db, entry.id, {
      state: "failed",
      detail: "GIF89a\u0000",
      checks: { command: "sh check.sh", exitCode: 1, output: "GIF89a\u0000 \ude00" },
    });
    expect(failed?.detail).toBe("GIF89a\ufffd");
    expect(failed?.checks?.output).toBe("GIF89a\ufffd \ufffd");
  });

  test("a landing that never finished is failed, not waited on for ever (ADR-0165)", async () => {
    // As an api that restarted mid-land would leave it: claimed forty minutes ago, never moved on.
    const ghost = await enqueue(booted.db.db, {
      workspaceId: ws,
      projectId: project,
      branch: "perch/ghost",
      base: "main",
    });
    await updateEntry(booted.db.db, ghost.id, {
      state: "landing",
      startedAt: new Date(Date.now() - 40 * 60_000),
    });
    branchWith("perch/four", "four.txt", "ok\n");
    const added = (await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
      method: "POST",
      json: { branch: "perch/four" },
    })) as { status: number; text: string };
    expect(added.status, added.text).toBe(201);
    await until(async () => {
      const rows = await queue();
      return rows.find((one) => one.branch === "perch/four")?.state === "landed";
    }, 120_000);
    const rows = await queue();
    const stale = rows.find((one) => one.branch === "perch/ghost");
    expect(stale?.state).toBe("failed");
    expect(stale?.detail ?? "").toContain("interrupted");
  }, 180_000);

  test("a branch git will not give a worktree is failed, never landed without its checks (X-spec-04)", async () => {
    // Checked out somewhere of its own already, so `worktree.create` cannot make the directory the
    // checks run in. Its one file fails those checks.
    const elsewhere = mkdtempSync(join(tmpdir(), "perch-elsewhere-"));
    rmSync(elsewhere, { recursive: true, force: true });
    git(checkout(), "worktree", "add", "-b", "perch/elsewhere", elsewhere, "main");
    writeFileSync(join(elsewhere, "elsewhere.txt"), "not ok\n");
    git(elsewhere, "add", ".");
    git(elsewhere, "commit", "-m", "add elsewhere.txt");
    const before = git(checkout(), "rev-parse", "main").trim();
    try {
      const added = await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
        method: "POST",
        json: { branch: "perch/elsewhere" },
      });
      expect(added.status, added.text).toBe(201);
      await until(async () =>
        (await queue()).some(
          (one) =>
            one.branch === "perch/elsewhere" && one.state !== "waiting" && one.state !== "landing",
        ),
      );
      const entry = (await queue()).find((one) => one.branch === "perch/elsewhere");
      expect(entry?.state).toBe("failed");
      expect(entry?.failure).toBe("runner");
      expect(entry?.detail ?? "").toContain("checks could not run");
      // The base did not move: an unchecked branch is not a landed one.
      expect(git(checkout(), "rev-parse", "main").trim()).toBe(before);
    } finally {
      git(checkout(), "worktree", "remove", "--force", elsewhere);
    }
  }, 180_000);

  test("a branch checked out in the project directory is failed, not landed unchecked (A-sm-08)", async () => {
    // Made the Git panel's way: checked out where the project is. Its one file fails the checks.
    git(checkout(), "checkout", "-b", "perch/here", "main");
    writeFileSync(join(checkout(), "here.txt"), "not ok\n");
    git(checkout(), "add", "here.txt");
    git(checkout(), "commit", "-m", "add here.txt");
    const before = git(checkout(), "rev-parse", "main").trim();
    try {
      const added = await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
        method: "POST",
        json: { branch: "perch/here" },
      });
      expect(added.status, added.text).toBe(201);
      await until(async () =>
        (await queue()).some(
          (one) =>
            one.branch === "perch/here" && one.state !== "waiting" && one.state !== "landing",
        ),
      );
      const entry = (await queue()).find((one) => one.branch === "perch/here");
      expect(entry?.state).toBe("failed");
      expect(entry?.failure).toBe("runner");
      expect(entry?.detail ?? "").toContain("checked out in the project directory");
      expect(git(checkout(), "rev-parse", "main").trim()).toBe(before);
    } finally {
      git(checkout(), "checkout", "main");
    }
  }, 180_000);

  test("a branch or base that is not a branch name is refused when it is queued (ADR-0164)", async () => {
    for (const json of [{ branch: "--exec=true" }, { branch: "perch/ok", base: "-f" }]) {
      const refused = await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
        method: "POST",
        json,
      });
      expect(refused.status, refused.text).toBe(422);
    }
    expect((await queue()).some((one) => one.branch === "--exec=true")).toBe(false);
  });

  test("a branch that is not there fails, and the queue makes no branch (A-sm-09)", async () => {
    const before = git(checkout(), "rev-parse", "main").trim();
    const added = await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
      method: "POST",
      json: { branch: "perch/login-fix" },
    });
    expect(added.status, added.text).toBe(201);
    await until(async () =>
      (await queue()).some(
        (one) =>
          one.branch === "perch/login-fix" && one.state !== "waiting" && one.state !== "landing",
      ),
    );
    const entry = (await queue()).find((one) => one.branch === "perch/login-fix");
    expect(entry?.state).toBe("failed");
    expect(entry?.failure).toBe("runner");
    expect(entry?.detail ?? "").toContain("no such branch");
    // Nothing was made from the base, and nothing landed.
    expect(git(checkout(), "branch", "--list", "perch/login-fix").trim()).toBe("");
    expect(git(checkout(), "rev-parse", "main").trim()).toBe(before);
  }, 180_000);

  test("each entry lands as the person who queued it, not whoever started the loop (A-sm-15)", async () => {
    // A second member of the workspace, who queues a branch while the first one's is landing.
    const email = `wren-queue-${Date.now()}@perch.test`;
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ name: "Wren", email, password: "correct horse battery staple" }),
    });
    expect(signUp.status).toBe(200);
    const wrenCookie = cookiesFrom(signUp);
    const invite = (await call(`/api/workspaces/${ws}/invites`, {
      method: "POST",
      json: { email, role: "member" },
    })) as { status: number; text: string; body: { accept_url: string } };
    expect(invite.status, invite.text).toBe(201);
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, { method: "POST", as: wrenCookie })).status,
    ).toBe(200);
    const robin = ((await call("/api/me")) as { body: { id: string } }).body.id;
    const wren = ((await call("/api/me", { as: wrenCookie })) as { body: { id: string } }).body.id;

    branchWith("perch/robins", "robins.txt", "ok\n");
    branchWith("perch/wrens", "wrens.txt", "ok\n");
    asked.length = 0;
    const path = `/api/workspaces/${ws}/projects/${project}/merge-queue`;
    const [first, second] = await Promise.all([
      call(path, { method: "POST", json: { branch: "perch/robins" } }),
      call(path, { method: "POST", json: { branch: "perch/wrens" }, as: wrenCookie }),
    ]);
    expect(first.status, first.text).toBe(201);
    expect(second.status, second.text).toBe(201);
    await until(async () =>
      (await queue())
        .filter((one) => one.branch === "perch/robins" || one.branch === "perch/wrens")
        .every((one) => one.state === "landed"),
    );
    await booted.mergeQueue.settled(120_000);

    // Whose runner access and whose shell each branch used: its own requester's, every time.
    const as = (branch: string) =>
      [...new Set(asked.filter((one) => one.branch === branch).map((one) => one.userId))].sort();
    expect(as("perch/robins")).toEqual([robin]);
    expect(as("perch/wrens")).toEqual([wren]);
  }, 180_000);

  test("a failed branch goes back to its agent only when the agent's own person queued it (ADR-0196)", async () => {
    // What the agent is told is what the branch's checks printed, and it acts as its owner.
    const robin = ((await call("/api/me")) as { body: { id: string } }).body.id;
    const [wren] = await booted.db.db
      .select()
      .from(schema.users)
      .where(like(schema.users.email, "wren-queue-%"));
    const row = await findProject(booted.db.db, ws, project);
    if (!wren || !row) throw new Error("the tests before this one made both");
    const opened = (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, {
      method: "POST",
      json: { engine: "fake" },
    })) as { body: { id: string } };
    const turns = async () =>
      ((await call(`/api/sessions/${opened.body.id}`)) as { body: { turns: number } }).body.turns;

    const failWith = async (branch: string, userId: string) => {
      branchWith(branch, `${branch.split("/")[1]}.txt`, "not ok\n");
      await booted.mergeQueue.add({
        project: row,
        branch,
        userId,
        sessionId: opened.body.id,
        by: { actor: { type: "user", id: userId }, meta: {} },
      });
      await until(async () =>
        (await queue()).some((one) => one.branch === branch && one.state === "failed"),
      );
      await booted.mergeQueue.settled(120_000);
    };
    await failWith("perch/by-wren", wren.id);
    expect(await turns()).toBe(0);
    await failWith("perch/by-robin", robin);
    expect(await turns()).toBe(1);
  }, 180_000);

  test("after a restart the queue picks itself up without anything new being queued (X-data-13, A-sm-16)", async () => {
    const robin = ((await call("/api/me")) as { body: { id: string } }).body.id;
    branchWith("perch/after", "after.txt", "ok\n");
    // As a restart leaves the queue: one landing the stopped api claimed a minute ago — well
    // inside the lease — and one branch waiting behind it. Nobody queues anything after this.
    const claimed = await enqueue(booted.db.db, {
      workspaceId: ws,
      projectId: project,
      branch: "perch/was-landing",
      base: "main",
      requestedBy: robin,
    });
    await updateEntry(booted.db.db, claimed.id, {
      state: "landing",
      startedAt: new Date(Date.now() - 60_000),
    });
    const waiting = await enqueue(booted.db.db, {
      workspaceId: ws,
      projectId: project,
      branch: "perch/after",
      base: "main",
      requestedBy: robin,
    });

    // The api that boots next: a queue service of its own, started the way boot starts it.
    const next = new MergeQueueService({
      db: booted.db,
      bus: booted.bus,
      log: booted.log,
      sessions: booted.sessions,
      work: booted.work,
      registry: booted.runners,
      resumeEveryMs: 100,
    });
    const stop = next.start();
    try {
      await until(async () => (await getEntry(booted.db.db, waiting.id))?.state === "landed");
      // The landing the old process never finished is released at once, not after the lease.
      const was = await getEntry(booted.db.db, claimed.id);
      expect(was?.state).toBe("failed");
      expect(was?.detail ?? "").toContain("interrupted");
      git(checkout(), "checkout", "main");
      expect(git(checkout(), "ls-tree", "--name-only", "HEAD")).toContain("after.txt");
    } finally {
      stop();
      await next.settled(60_000);
    }
  }, 180_000);

  type Item = { id: string; identifier: string; state: string; session_id: string | null };

  const mergePath = (on = project) => `/api/workspaces/${ws}/projects/${on}/merge-queue`;

  const itemNow = async (id: string) =>
    ((await call(`/api/work-items/${id}`)) as { body: Item }).body;

  async function enqueued(json: { branch?: string; work_item_id?: string }): Promise<Entry> {
    const added = (await call(mergePath(), { method: "POST", json })) as {
      status: number;
      text: string;
      body: Entry;
    };
    expect(added.status, added.text).toBe(201);
    return added.body;
  }

  /** The entry once it is over, however it ended. */
  async function over(id: string): Promise<Entry> {
    const now = async () => (await queue()).find((one) => one.id === id);
    await until(async () => !["waiting", "landing"].includes((await now())?.state ?? "waiting"));
    const entry = await now();
    if (!entry) throw new Error("the entry is gone");
    return entry;
  }

  /** An item an agent has worked on; by the end of it the item is in review. */
  async function workedOn(title: string, engine: string, prompt: string, state = "in_review") {
    const made = (await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
      method: "POST",
      json: { title },
    })) as { status: number; text: string; body: Item };
    expect(made.status, made.text).toBe(201);
    const started = await call(`/api/work-items/${made.body.id}/start-session`, {
      method: "POST",
      json: { engine, prompt },
    });
    expect(started.status, started.text).toBe(201);
    await until(async () => (await itemNow(made.body.id)).state === state);
    return { id: made.body.id, branch: `perch/${made.body.identifier.toLowerCase()}` };
  }

  /** The project's check command, for as long as a test needs another one. */
  async function withChecks(command: string, run: () => Promise<void>): Promise<void> {
    const row = await findProject(booted.db.db, ws, project);
    if (!row) throw new Error("no project");
    const set = (config: typeof row.config) =>
      booted.db.db.update(schema.projects).set({ config }).where(eq(schema.projects.id, project));
    await set({ ...row.config, run: { check: command } });
    try {
      await run();
    } finally {
      await set(row.config);
    }
  }

  test("only what is committed lands: work that is not is named, and nothing is said to have landed", async () => {
    const before = git(checkout(), "rev-parse", "main").trim();
    const item = await workedOn("Write a poem", "fake", "poem");
    // Written after the agent's round: nobody has committed it, and it would pass the checks.
    writeFileSync(join(worktree(item.branch), "poem.txt"), "ok\n");
    asked.length = 0;
    const dirty = await over((await enqueued({ work_item_id: item.id })).id);
    expect(dirty).toMatchObject({ state: "failed", failure: "runner", head: null });
    expect(dirty.detail).toContain("not committed");
    expect(dirty.detail).toContain("poem.txt");
    // The checks were not run on files that would not have landed.
    expect(asked.some((one) => one.method === "exec")).toBe(false);
    expect(readFileSync(join(worktree(item.branch), "poem.txt"), "utf8")).toBe("ok\n");

    // Without them the branch is what it was made from, and that is not a landing either.
    rmSync(join(worktree(item.branch), "poem.txt"));
    const empty = await over((await enqueued({ work_item_id: item.id })).id);
    expect(empty).toMatchObject({ state: "failed", failure: "runner", head: null });
    expect(empty.detail).toContain("nothing to land");
    expect(git(checkout(), "rev-parse", "main").trim()).toBe(before);
  }, 120_000);

  test("landing leaves the project directory on the branch somebody has open there", async () => {
    git(checkout(), "checkout", "-b", "paiges", "main");
    try {
      const item = await workedOn("Add a page", "writer", "page.txt\nok\n");
      const entry = await over((await enqueued({ work_item_id: item.id })).id);
      expect(entry.state, entry.detail ?? "").toBe("landed");
      expect(git(checkout(), "rev-parse", "main").trim()).toBe(entry.head ?? "");
      expect(git(checkout(), "ls-tree", "--name-only", "main")).toContain("page.txt");
      expect(git(checkout(), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("paiges");
      expect(existsSync(join(checkout(), "page.txt"))).toBe(false);
    } finally {
      git(checkout(), "checkout", "main");
    }
  }, 120_000);

  test("the agent whose branch fails is asked to fix it, though its session is over", async () => {
    const item = await workedOn("Add a menu", "writer", "menu.txt\nnot ok\n");
    const heard: string[] = [];
    const stops = [
      booted.bus.subscribe("work_item.state_changed", (event) => {
        if (event.payload.workItemId === item.id) heard.push(event.payload.state);
      }),
    ];
    told.length = 0;
    const entry = await over((await enqueued({ work_item_id: item.id })).id);
    expect(entry).toMatchObject({ state: "failed", failure: "checks" });
    await until(() => told.length > 0);
    // Its own branch, its own engine, and what the checks said; and what the work was, because a new
    // session has not been told.
    expect(told[0]).toMatchObject({ engine: "writer", worktree: item.branch });
    expect(told[0]?.text).toContain("menu.txt is not ok");
    expect(told[0]?.text).toContain("Add a menu");
    await until(async () => (await itemNow(item.id)).state === "in_review");
    for (const stop of stops) stop();
    // The board and the bots heard every move of it.
    expect(heard).toEqual(["needs_you", "running", "in_review"]);
    const asked_ = (await queue()).find((one) => one.id === entry.id);
    const sessions = await sessionsForWorkItem(booted.db.db, item.id);
    expect(sessions).toHaveLength(2);
    expect((asked_ as Entry & { session_id: string }).session_id).toBe(sessions[0]?.id ?? "");
  }, 120_000);

  test("work that is cancelled while it waits does not land, and a branch can be taken out", async () => {
    const item = await workedOn("Add a banner", "writer", "banner.txt\nok\n");
    branchWith("perch/slow", "slow.txt", "ok\n");
    branchWith("perch/regret", "regret.txt", "ok\n");
    const cancelled: string[] = [];
    const stop = booted.bus.subscribe("merge.cancelled", (event) => {
      cancelled.push(event.payload.branch);
    });
    await withChecks("sleep 2 && sh check.sh", async () => {
      const slow = await enqueued({ branch: "perch/slow" });
      const banner = await enqueued({ work_item_id: item.id });
      const regret = await enqueued({ branch: "perch/regret" });
      await until(async () => (await getEntry(booted.db.db, slow.id))?.state === "landing");
      expect(
        (
          await call(`/api/work-items/${item.id}`, {
            method: "PATCH",
            json: { state: "cancelled" },
          })
        ).status,
      ).toBe(200);
      const out = (await call(`${mergePath()}/${regret.id}`, { method: "DELETE" })) as {
        status: number;
        text: string;
        body: Entry;
      };
      expect(out.status, out.text).toBe(200);
      expect(out.body.state).toBe("cancelled");
      // What is landing is past that, and an entry of another project is not there.
      expect((await call(`${mergePath()}/${slow.id}`, { method: "DELETE" })).status).toBe(409);
      expect(
        (await call(`${mergePath(crypto.randomUUID())}/${regret.id}`, { method: "DELETE" })).status,
      ).toBe(404);
      expect((await over(slow.id)).state).toBe("landed");
      expect((await over(banner.id)).state).toBe("cancelled");
    });
    stop();
    expect(cancelled.sort()).toEqual([item.branch, "perch/regret"].sort());
    expect((await itemNow(item.id)).state).toBe("cancelled");
    const files = git(checkout(), "ls-tree", "--name-only", "main");
    expect(files).toContain("slow.txt");
    expect(files).not.toContain("banner.txt");
    expect(files).not.toContain("regret.txt");
  }, 120_000);

  test("an item closed while its checks run: done lands, cancelled does not, and the directory goes after", async () => {
    for (const [name, state, ends] of [
      ["footer", "cancelled", "cancelled"],
      ["sidebar", "done", "landed"],
    ] as const) {
      const item = await workedOn(`Add a ${name}`, "writer", `${name}.txt\nok\n`);
      const dir = worktree(item.branch);
      await withChecks(`sleep 2 && test -f ${name}.txt && sh check.sh`, async () => {
        const entry = await enqueued({ work_item_id: item.id });
        await until(async () => (await getEntry(booted.db.db, entry.id))?.state === "landing");
        await call(`/api/work-items/${item.id}`, { method: "PATCH", json: { state } });
        // The checks are running in it, so it is still there.
        expect(existsSync(dir)).toBe(true);
        const ended = await over(entry.id);
        expect(ended.state, ended.detail ?? "").toBe(ends);
      });
      await until(() => !existsSync(dir));
      expect((await itemNow(item.id)).state).toBe(state);
    }
    const files = git(checkout(), "ls-tree", "--name-only", "main");
    expect(files).toContain("sidebar.txt");
    expect(files).not.toContain("footer.txt");
  }, 120_000);

  test("half of an agent's work does not land while it is still at it", async () => {
    const item = await workedOn("Do both halves", "half", "both", "needs_you");
    const entry = await over((await enqueued({ work_item_id: item.id })).id);
    expect(entry).toMatchObject({ state: "failed", failure: "runner" });
    expect(entry.detail).toContain("still working");
    expect(git(checkout(), "ls-tree", "--name-only", "main")).not.toContain("half.txt");
    // Where its agent is, the item is: the queue does not speak for it.
    expect((await itemNow(item.id)).state).toBe("needs_you");
    const [session] = await sessionsForWorkItem(booted.db.db, item.id);
    if (session) await booted.sessions.cancel(session);
    // Stopped is not finished: nobody has anything to review, and the item waits for a person.
    await until(async () => (await booted.sessions.get(session?.id ?? ""))?.status === "ended");
    await until(async () => (await getWorkItem(booted.db.db, item.id))?.sessionId === null);
    expect((await itemNow(item.id)).state).toBe("needs_you");
  }, 120_000);

  test("a branch queued by name can be checked out again once its checks have run", async () => {
    git(checkout(), "checkout", "-b", "fix/mine", "main");
    writeFileSync(join(checkout(), "mine.txt"), "not ok\n");
    git(checkout(), "add", "mine.txt");
    git(checkout(), "commit", "-m", "mine");
    git(checkout(), "checkout", "main");
    const worktrees = () => git(checkout(), "worktree", "list").trim().split("\n").length;
    const before = worktrees();
    // A check leaves things behind, as checks do.
    await withChecks("echo report > report.out && sh check.sh", async () => {
      const entry = await over((await enqueued({ branch: "fix/mine" })).id);
      expect(entry).toMatchObject({ state: "failed", failure: "checks" });
    });
    await booted.mergeQueue.settled(60_000);
    expect(worktrees()).toBe(before);
    git(checkout(), "checkout", "fix/mine");
    writeFileSync(join(checkout(), "mine.txt"), "ok\n");
    git(checkout(), "commit", "-am", "better");
    git(checkout(), "checkout", "main");
    expect((await over((await enqueued({ branch: "fix/mine" })).id)).state).toBe("landed");
    await booted.mergeQueue.settled(60_000);
    expect(worktrees()).toBe(before);
  }, 120_000);

  test("what an agent did in a branch's directory while the checks ran is not thrown away with it", async () => {
    branchWith("perch/shared", "shared.txt", "ok\n");
    const robin = ((await call("/api/me")) as { body: { id: string } }).body.id;
    const dir = worktree("perch/shared");
    // In no worktree when it is queued, so the one the checks run in is the queue's own.
    git(checkout(), "worktree", "remove", dir);
    await withChecks("sleep 2 && sh check.sh", async () => {
      asked.length = 0;
      const entry = await enqueued({ branch: "perch/shared" });
      await until(() => asked.some((one) => one.method === "exec"));
      // An agent is given the branch, writes something, and is over before the checks are.
      const row = await findProject(booted.db.db, ws, project);
      if (!row) throw new Error("no project");
      const session = await booted.sessions.create({
        project: row,
        userId: robin,
        engine: "fake",
        worktree: "perch/shared",
        by: { actor: { type: "user", id: robin }, meta: {} },
      });
      writeFileSync(join(dir, "idea.md"), "only here\n");
      await booted.sessions.settle(session);
      const ended = await over(entry.id);
      expect(ended.state, ended.detail ?? "").toBe("landed");
    });
    await booted.mergeQueue.settled(60_000);
    expect(readFileSync(join(dir, "idea.md"), "utf8")).toBe("only here\n");
    git(checkout(), "worktree", "remove", "--force", dir);
  }, 120_000);

  test("another project's item is not there to queue, and is not moved", async () => {
    const other = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "another-site", source: "empty", default_branch: "main" },
    })) as { status: number; body: { id: string } };
    expect(other.status).toBe(201);
    const stray = (await call(`/api/workspaces/${ws}/projects/${other.body.id}/work-items`, {
      method: "POST",
      json: { title: "somewhere else" },
    })) as { body: Item };
    const refused = await call(mergePath(), {
      method: "POST",
      json: { branch: "main", work_item_id: stray.body.id },
    });
    expect(refused.status, refused.text).toBe(404);
    expect((await itemNow(stray.body.id)).state).toBe("backlog");
  }, 60_000);

  test("two presses at the same moment are one place in the queue", async () => {
    const robin = ((await call("/api/me")) as { body: { id: string } }).body.id;
    const row = await findProject(booted.db.db, ws, project);
    if (!row) throw new Error("no project");
    branchWith("perch/double", "double.txt", "ok\n");
    const queued: string[] = [];
    const stop = booted.bus.subscribe("merge.queued", (event) => {
      queued.push(event.payload.entryId);
    });
    const press = () =>
      booted.mergeQueue.add({
        project: row,
        branch: "perch/double",
        userId: robin,
        by: { actor: { type: "user", id: robin }, meta: {} },
      });
    const [first, second] = await Promise.all([press(), press()]);
    stop();
    expect(second.id).toBe(first.id);
    expect(queued).toEqual([first.id]);
    expect((await over(first.id)).state).toBe("landed");
  }, 60_000);
});
