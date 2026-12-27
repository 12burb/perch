import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import { generateMasterKey } from "@perch/vault";
import { type Booted, boot } from "../src/boot.ts";
import { loadEnv } from "../src/env.ts";
import { silentLogger } from "../src/logging.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { type PullRequestDetail, reviewTurn } from "../src/services/pull-requests.ts";
import { bootTestApp, sessionIs } from "../src/testing.ts";
import { generateAppKey, type StandInGitHub, startStandInGitHub } from "./fixtures/github.ts";

/**
 * Task 3.20 (spec §5.1 "Pull Requests page in Phase 3 with inline comments, request changes, 'ask
 * the agent to address review'"): the acceptance is that a review comment becomes a turn and the
 * push answers it.
 *
 * The repository is real and so is the clone, the branch and the push — the stand-in GitHub serves
 * git's own smart protocol. What it stands in for is the review, because a review is somebody's
 * opinion and there is nobody here to have one.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let dataDir = "";
let overrides: Record<string, string> = {};
let github: StandInGitHub;
let appKeyPem = "";
let cookie = "";
let ws = "";
let project = "";
let connection = "";

const BRANCH = "perch/answer";
/** Longer than any engine here takes over an event, and short enough to wait out. */
const SILENCE_MS = 3_000;

/** It writes into the checkout it was given, which for this session is the branch's worktree. */
const fixer = new FakeEngine({
  id: "fixer",
  script: (turn, context) => {
    const dir = worktree(context.params.worktree ?? "");
    // It only knows what to write because the turn told it: the review is the instruction.
    const wanted = /should be (\d+)/.exec(turn.text)?.[1] ?? "?";
    writeFileSync(join(dir, "answer.txt"), `${wanted}\n`);
    return [
      {
        type: "tool_result",
        id: "w",
        output: "wrote answer.txt",
        diff: [
          {
            path: "answer.txt",
            patch: `+${wanted}\n`,
            additions: 1,
            deletions: 1,
            status: "modified",
          },
        ],
      },
      { type: "done" },
    ];
  },
});

/** It writes and then stops on a permission, so there is a round to stop. */
const holder = new FakeEngine({
  id: "holder",
  script: (_turn, context) => {
    writeFileSync(join(worktree(context.params.worktree ?? ""), "answer.txt"), "half of it\n");
    return [{ type: "permission", id: "hold", tool: "fs.write", args: {} }, { type: "done" }];
  },
});

/** Its first round never ends by itself; told to go on, it writes the answer. */
const relapser = new FakeEngine({
  id: "relapser",
  script: (turn, context) => {
    if (!turn.text.startsWith("go on")) {
      return [{ type: "permission", id: "hold", tool: "fs.write", args: {} }, { type: "done" }];
    }
    writeFileSync(join(worktree(context.params.worktree ?? ""), "answer.txt"), "46\n");
    return [{ type: "done" }];
  },
});

function checkout(): string {
  return join(projectsDir, ws, project);
}

const options = {
  engines: [fixer, holder, relapser],
  sessions: { silenceMs: SILENCE_MS },
};

function worktree(branch: string): string {
  return join(`${checkout()}.worktrees`, branch.replace(/\//g, "-"));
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
  github = await startStandInGitHub({ files: { "answer.txt": "?\n", "README.md": "# it\n" } });
  appKeyPem = await generateAppKey();
  projectsDir = mkdtempSync(join(tmpdir(), "perch-prs-"));
  dataDir = mkdtempSync(join(tmpdir(), "perch-prs-data-"));
  overrides = {
    DATABASE_URL: `pglite://${join(dataDir, "db")}`,
    PERCH_MASTER_KEY: generateMasterKey(),
    PERCH_LOG_LEVEL: "silent",
    PERCH_DATA_DIR: join(dataDir, "data"),
  };
  begin(await bootTestApp(overrides, options));
}, 120_000);

/** The api, on the runner that has the projects. */
function begin(app: Booted): void {
  booted = app;
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}

afterAll(async () => {
  await running.stop();
  github.stop();
  rmSync(projectsDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

async function until(check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("it never happened");
}

type SessionBody = { status: string; status_message: string | null };

async function sessionOf(id: string): Promise<SessionBody> {
  return ((await call(`/api/sessions/${id}`)) as { body: SessionBody }).body;
}

/** The session, once its round and what follows it are over. */
async function untilOver(id: string): Promise<SessionBody> {
  await until(async () => ["ended", "error"].includes((await sessionOf(id)).status));
  return sessionOf(id);
}

/** The button: hands a pull request's review to the agent. */
async function address(number = 7, engine = "fixer") {
  return (await call(`/api/workspaces/${ws}/projects/${project}/pull-requests/${number}/address`, {
    method: "POST",
    json: { connection_id: connection, engine },
  })) as { status: number; text: string; body: { session_id: string } };
}

describe("the Pull Requests page (task 3.20)", () => {
  test("a cloned project, a branch, and a review waiting on it", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-prs-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    cookie = cookiesFrom(signUp);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Reviews" } })) as {
        body: { id: string };
      }
    ).body.id;

    const made = (await call(`/api/workspaces/${ws}/connections`, {
      method: "POST",
      json: {
        kind: "github_app",
        provider: "github",
        app_id: "424242",
        private_key: appKeyPem,
        installation_id: "77",
        api_base: github.url,
      },
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    connection = made.body.id;

    const cloned = (await call(`/api/workspaces/${ws}/projects/clone`, {
      method: "POST",
      json: {
        name: "cloned",
        repo_url: github.repoUrl,
        auth: { kind: "connection", connection_id: connection },
      },
    })) as { status: number; text: string; body: { id: string } };
    expect(cloned.status, cloned.text).toBe(201);
    project = cloned.body.id;
    await until(async () => {
      const row = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string; status_message: string | null };
      };
      if (row.body.status === "error") throw new Error(row.body.status_message ?? "clone failed");
      return row.body.status === "ready";
    }, 60_000);

    // The branch a session would have left: the answer, still wrong.
    git(checkout(), "checkout", "-b", BRANCH);
    writeFileSync(join(checkout(), "answer.txt"), "41\n");
    git(checkout(), "commit", "-am", "an answer");
    const sha = git(checkout(), "rev-parse", "HEAD").trim();
    git(checkout(), "checkout", "main");

    // And the review that is waiting on it, with one comment on one line.
    github.pulls.set(7, {
      number: 7,
      title: "An answer",
      branch: BRANCH,
      sha,
      body: "Adds the answer.",
      comments: [
        { id: 11, path: "answer.txt", line: 1, body: "this should be 42", author: "wren" },
      ],
      reviews: [
        { id: 21, state: "CHANGES_REQUESTED", body: "Nearly.", author: "wren" },
        { id: 22, state: "APPROVED", body: "", author: "kit" },
      ],
      checks: [
        { name: "build", status: "completed", conclusion: "success" },
        { name: "test", status: "completed", conclusion: "failure" },
      ],
    });
  }, 180_000);

  test("the page: the list, and one of them with its comments and its checks", async () => {
    const list = (await call(
      `/api/workspaces/${ws}/projects/${project}/pull-requests?connection_id=${connection}`,
    )) as { status: number; text: string; body: { pull_requests: { number: number }[] } };
    expect(list.status, list.text).toBe(200);
    expect(list.body.pull_requests.map((one) => one.number)).toEqual([7]);
    // Newest first: past fifty, the ones left out are the oldest.
    const seven = github.pulls.get(7);
    if (!seven) throw new Error("no pull request 7");
    github.pulls.set(8, { ...seven, number: 8 });
    const two = (await call(
      `/api/workspaces/${ws}/projects/${project}/pull-requests?connection_id=${connection}`,
    )) as { body: { pull_requests: { number: number }[] } };
    github.pulls.delete(8);
    expect(two.body.pull_requests.map((one) => one.number)).toEqual([8, 7]);

    const one = (await call(
      `/api/workspaces/${ws}/projects/${project}/pull-requests/7?connection_id=${connection}`,
    )) as {
      status: number;
      text: string;
      body: {
        title: string;
        head: { branch: string };
        comments: { path: string; line: number; body: string; diff_hunk: string | null }[];
        reviews: { state: string }[];
        checks: { name: string; conclusion: string | null }[];
      };
    };
    expect(one.status, one.text).toBe(200);
    expect(one.body.title).toBe("An answer");
    expect(one.body.head.branch).toBe(BRANCH);
    // Inline: the file and the line, which is the whole difference between a review and a chat.
    expect(one.body.comments).toHaveLength(1);
    expect(one.body.comments[0]).toMatchObject({ path: "answer.txt", line: 1 });
    expect(one.body.comments[0]?.diff_hunk).toContain("@@");
    expect(one.body.reviews.map((r) => r.state).sort()).toEqual(["APPROVED", "CHANGES_REQUESTED"]);
    // And what the checks made of it, which is the other half of a reviewer's decision.
    expect(one.body.checks.find((c) => c.name === "test")?.conclusion).toBe("failure");

    // The token that fetched all of that is in none of it.
    expect(one.text).not.toContain("ghs_minted");
  }, 120_000);

  test("what comes after the first page is there too, and what failed comes first", async () => {
    const seven = github.pulls.get(7);
    if (!seven) throw new Error("no pull request 7");
    type Page = {
      status: number;
      body: {
        comments: { id: number }[];
        reviews: unknown[];
        checks: { name: string }[];
        truncated: boolean;
        checks_unread: boolean;
      };
    };
    const read = (number: number) =>
      call(
        `/api/workspaces/${ws}/projects/${project}/pull-requests/${number}?connection_id=${connection}`,
      ) as Promise<Page>;
    const many = <T>(count: number, one: (n: number) => T) =>
      Array.from({ length: count }, (_, at) => one(at + 1));
    github.pulls.set(9, {
      ...seven,
      number: 9,
      sha: "9".repeat(40),
      comments: many(130, (id) => ({ id, path: "answer.txt", line: id, body: `no. ${id}` })),
      reviews: many(130, (id) => ({ id, state: "COMMENTED", body: "" })),
      checks: many(145, (n) => ({
        name: `check ${n}`,
        status: n === 5 ? "in_progress" : "completed",
        conclusion: n === 5 ? null : n === 141 ? "failure" : n === 7 ? "skipped" : "success",
      })),
    });
    const { status, body } = await read(9);
    expect(status).toBe(200);
    expect(body.checks).toHaveLength(145);
    expect(body.checks.slice(0, 2).map((one) => one.name)).toEqual(["check 141", "check 5"]);
    // In the order they were left, up to the newest.
    expect(body.comments.map((one) => one.id)).toEqual(many(130, (id) => id));
    expect(body.reviews).toHaveLength(130);
    expect(body).toMatchObject({ truncated: false, checks_unread: false });

    // Past a thousand it stops, and says so; what is left out is the beginning.
    github.pulls.set(9, {
      ...seven,
      number: 9,
      sha: "9".repeat(40),
      comments: many(1_050, (id) => ({ id, path: "answer.txt", line: id, body: "" })),
    });
    const long = await read(9);
    expect(long.body.truncated).toBe(true);
    expect(long.body.comments).toHaveLength(1_000);
    expect(long.body.comments.at(-1)?.id).toBe(1_050);
    github.pulls.delete(9);
  }, 120_000);

  test("a review that is too long for one turn is cut at its beginning, and says so", () => {
    const comment = (id: number, body: string) => ({
      id,
      path: "answer.txt",
      line: id,
      body,
      author: "wren",
      diffHunk: null,
    });
    const pr: PullRequestDetail = {
      number: 7,
      title: "The answer",
      url: "",
      state: "open",
      draft: false,
      head: { branch: "answer", sha: "7", repo: null },
      base: { branch: "main", repo: null },
      author: "robin",
      updatedAt: "",
      body: "",
      checks: [],
      checksUnread: false,
      comments: [comment(1, "first"), comment(2, "second")],
      reviews: [{ id: 1, author: "wren", state: "CHANGES_REQUESTED", body: "Two things." }],
      truncated: false,
    };
    const short = reviewTurn(pr);
    expect(short).toContain("Two things.");
    expect(short).toContain("answer.txt:1 — wren: first");
    expect(short).not.toContain("longer than this");

    const long = reviewTurn({
      ...pr,
      comments: Array.from({ length: 1_000 }, (_, at) => comment(at + 1, "\u00e9".repeat(200))),
    });
    // What one argument of a command can be on Linux.
    expect(Buffer.byteLength(long)).toBeLessThan(128 * 1024);
    expect(long).toContain("longer than this");
    expect(long).toContain("answer.txt:1000 ");
    expect(long).not.toContain("answer.txt:1 ");
  });

  test("request changes says why, or it is not a request", async () => {
    const empty = await call(`/api/workspaces/${ws}/projects/${project}/pull-requests/7/reviews`, {
      method: "POST",
      json: { connection_id: connection, verdict: "request_changes" },
    });
    expect(empty.status).toBe(422);

    const said = await call(`/api/workspaces/${ws}/projects/${project}/pull-requests/7/reviews`, {
      method: "POST",
      json: {
        connection_id: connection,
        verdict: "request_changes",
        body: "One more thing.",
      },
    });
    expect(said.status, said.text).toBe(201);
    expect(github.reviews.at(-1)).toMatchObject({
      number: 7,
      event: "REQUEST_CHANGES",
      body: "One more thing.",
    });
  }, 120_000);

  test("the acceptance: a review comment becomes a turn, and the push answers it", async () => {
    const asked = (await call(`/api/workspaces/${ws}/projects/${project}/pull-requests/7/address`, {
      method: "POST",
      json: { connection_id: connection, engine: "fixer" },
    })) as {
      status: number;
      text: string;
      body: { session_id: string; comments: number; branch: string };
    };
    expect(asked.status, asked.text).toBe(201);
    expect(asked.body.comments).toBe(1);
    expect(asked.body.branch).toBe(BRANCH);

    // The turn it was given is the review: the file, the line, and what was said on it.
    const events = (await call(`/api/sessions/${asked.body.session_id}/events`)) as {
      body: { events: { event: { type: string; text?: string } }[] };
    };
    const turn = events.body.events.find((one) => one.event.type === "turn")?.event.text ?? "";
    expect(turn).toContain("answer.txt:1");
    expect(turn).toContain("this should be 42");
    expect(turn).toContain("wren");
    // The review body rides along; the approval does not, because it asked for nothing.
    expect(turn).toContain("Nearly.");

    // It worked on the pull request's own branch, in a worktree of its own (`fixer` writes there).
    // The push is the answer, and nobody had to make it: when the session is over, what the agent
    // wrote is committed by whoever asked, and is on the branch the pull request is for.
    const over = await untilOver(asked.body.session_id);
    expect(over).toMatchObject({ status: "ended", status_message: `Pushed to ${BRANCH}.` });
    expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("42");
    expect(git(github.bare, "log", "-1", "--format=%an: %s", BRANCH).trim()).toBe(
      "Robin: Address the review on #7",
    );
    // Not as another pull request, and the transcript says that it went.
    expect(github.seen.some((one) => one.path.endsWith("/pulls") && one.method === "POST")).toBe(
      false,
    );
    const after = (await call(`/api/sessions/${asked.body.session_id}/events`)) as {
      body: { events: { event: { type: string; output?: string } }[] };
    };
    expect(after.body.events.map((one) => one.event.output)).toContain(`Pushed to ${BRANCH}.`);

    // Its directory went with it: git checks a branch out once, and it is somebody's own branch.
    expect(existsSync(worktree(BRANCH))).toBe(false);
    git(checkout(), "checkout", "-q", BRANCH);
    const mine = await address();
    expect(mine.status, mine.text).toBe(409);
    expect(mine.text).toContain(`${BRANCH} is checked out in the project's own directory`);
    git(checkout(), "checkout", "-q", "main");

    // One agent at a time on a branch: what another has half done there is not this answer's.
    await sessionIs(booted.db.db, asked.body.session_id, "running");
    const busy = await address();
    expect(busy.status, busy.text).toBe(409);
    expect(busy.text).toContain(`working on ${BRANCH} already`);
    await sessionIs(booted.db.db, asked.body.session_id, "ended");

    // Asked again with nothing left to change, it pushes nothing and says so.
    const again = await address();
    expect(again.status, again.text).toBe(201);
    expect(await untilOver(again.body.session_id)).toMatchObject({
      status: "ended",
      status_message: "The agent changed nothing, so nothing was pushed.",
    });
  }, 300_000);

  test("an answer that cannot be pushed says why, and the next turn tries again", async () => {
    const seven = github.pulls.get(7);
    if (!seven) throw new Error("no pull request 7");
    github.pulls.set(7, {
      ...seven,
      comments: [{ id: 12, path: "answer.txt", line: 1, body: "it should be 43", author: "wren" }],
    });
    const protect = (yaml: string) =>
      call(`/api/workspaces/${ws}/policy`, { method: "PUT", json: { yaml } });
    const yaml = `version: 1\ngit:\n  protectedBranches: ["${BRANCH}"]\n`;
    expect((await protect(yaml)).status).toBe(200);
    let sessionId = "";
    try {
      sessionId = (await address()).body.session_id;
      const refused = await untilOver(sessionId);
      expect(refused.status).toBe("error");
      expect(refused.status_message).toContain("The answer to #7 was not pushed");
      expect(refused.status_message).toContain(BRANCH);
    } finally {
      await protect("");
    }
    expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("42");
    // The work is committed where it was done; one more word in the session sends it.
    const more = await call(`/api/sessions/${sessionId}/turns`, {
      method: "POST",
      json: { text: "it should be 43, and it may go now" },
    });
    expect(more.status, more.text).toBe(202);
    await until(async () => (await sessionOf(sessionId)).status === "ended");
    expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("43");
  }, 120_000);

  test("an answer on its way is nobody's silence, and nobody else's turn", async () => {
    const seven = github.pulls.get(7);
    if (!seven) throw new Error("no pull request 7");
    github.pulls.set(7, {
      ...seven,
      comments: [{ id: 13, path: "answer.txt", line: 1, body: "it should be 44", author: "wren" }],
    });
    const link = booted.runners.list()[0]?.link;
    if (!link) throw new Error("no runner attached");
    const real = link.call;
    const pushing = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    link.call = async (method, params, options) => {
      if (method === "git.push") {
        pushing.resolve();
        await go.promise;
      }
      return await real(method, params, options);
    };
    const stopped: string[] = [];
    const cancel = fixer.cancel.bind(fixer);
    fixer.cancel = async (id) => {
      stopped.push(id);
      await cancel(id);
    };
    try {
      // Pressed twice at once, which is one agent.
      const both = await Promise.all([address(), address()]);
      expect(both.map((one) => one.status).sort()).toEqual([201, 409]);
      const asked = both.find((one) => one.status === 201);
      if (!asked) throw new Error("nobody was asked");
      await pushing.promise;
      const busy = await address();
      expect(busy.status, busy.text).toBe(409);
      expect(busy.text).toContain(`working on ${BRANCH} already`);
      // As long as a project's checks and a push may take, the engine has nothing more to say.
      await Bun.sleep(SILENCE_MS + 1_000);
      expect(stopped).toEqual([]);
      go.resolve();
      expect(await untilOver(asked.body.session_id)).toMatchObject({
        status: "ended",
        status_message: `Pushed to ${BRANCH}.`,
      });
      expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("44");
    } finally {
      go.resolve();
      link.call = real;
      fixer.cancel = cancel;
    }
  }, 120_000);

  test("an agent that is stopped has not answered", async () => {
    const asked = await address(7, "holder");
    expect(asked.status, asked.text).toBe(201);
    const id = asked.body.session_id;
    await until(async () => (await sessionOf(id)).status === "needs_you");
    expect((await call(`/api/sessions/${id}/cancel`, { method: "POST" })).status).toBe(200);
    expect(await untilOver(id)).toEqual(
      expect.objectContaining({ status: "ended", status_message: "stopped before it was done" }),
    );
    // What it had written is where it wrote it, for whoever asks next.
    expect(git(worktree(BRANCH), "status", "--porcelain").trim()).toBe("M answer.txt");
    expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("44");
  }, 120_000);

  test("an answer that an api restart cut short is pushed by the round that ends it", async () => {
    const asked = await address(7, "relapser");
    expect(asked.status, asked.text).toBe(201);
    const id = asked.body.session_id;
    await until(async () => (await sessionOf(id)).status === "needs_you");
    await running.stop();
    const log = silentLogger();
    begin(await boot({ env: loadEnv(overrides), log, ...options }));
    expect(await untilOver(id)).toMatchObject({ status: "error" });
    const sent = await call(`/api/sessions/${id}/turns`, {
      method: "POST",
      json: { text: "go on" },
    });
    expect(sent.status, sent.text).toBe(202);
    await until(async () => (await sessionOf(id)).status === "ended");
    expect((await sessionOf(id)).status_message).toBe(`Pushed to ${BRANCH}.`);
    expect(git(github.bare, "show", `${BRANCH}:answer.txt`).trim()).toBe("46");
  }, 120_000);

  test("a pull request from a fork is refused, whatever its branch is called", async () => {
    // Somebody's `topic` in a fork, and a branch of the same name here that has nothing to do with it.
    git(checkout(), "branch", "topic");
    const sessions = async () =>
      (
        (await call(`/api/workspaces/${ws}/projects/${project}/sessions`)) as {
          body: { sessions: unknown[] };
        }
      ).body.sessions.length;
    const before = await sessions();
    for (const [from, reason] of [
      ["someone/r", "comes from someone/r"],
      [null, "is gone"],
    ] as const) {
      github.pulls.set(12, {
        number: 12,
        title: "From a fork",
        branch: "topic",
        sha: "0".repeat(40),
        from,
        comments: [{ id: 41, path: "README.md", line: 1, body: "please", author: "wren" }],
      });
      const refused = await address(12);
      expect(refused.status, refused.text).toBe(422);
      expect(refused.text).toContain(reason);
    }
    expect(await sessions()).toBe(before);
    // The repository's own name may be spelled in either case.
    github.pulls.set(12, {
      number: 12,
      title: "Not from a fork",
      branch: "topic",
      sha: "0".repeat(40),
      from: "O/R",
      comments: [{ id: 41, path: "README.md", line: 1, body: "should be 1", author: "wren" }],
    });
    const taken = await address(12);
    expect(taken.status, taken.text).toBe(201);
    await untilOver(taken.body.session_id);
    // Nor is one of a repository that has been renamed since the project was told of it.
    github.pulls.set(12, {
      number: 12,
      title: "Not from a fork either",
      branch: "topic",
      sha: "0".repeat(40),
      from: "o/renamed",
      into: "o/renamed",
      comments: [{ id: 41, path: "README.md", line: 1, body: "should be 2", author: "wren" }],
    });
    const renamed = await address(12);
    expect(renamed.status, renamed.text).toBe(201);
    await untilOver(renamed.body.session_id);
    github.pulls.delete(12);
  }, 120_000);

  test("a review that is words alone is one to address, and an approval is not", async () => {
    git(checkout(), "branch", "words");
    const asked = (state: string) =>
      github.pulls.set(13, {
        number: 13,
        title: "Rename it",
        branch: "words",
        sha: "0".repeat(40),
        reviews: [{ id: 51, state, body: "The whole module should be 7", author: "wren" }],
      });
    asked("APPROVED");
    expect((await address(13)).status).toBe(422);
    asked("CHANGES_REQUESTED");
    const taken = await address(13);
    expect(taken.status, taken.text).toBe(201);
    const events = JSON.stringify(
      (await call(`/api/sessions/${taken.body.session_id}/events`)).body,
    );
    expect(events).toContain("wren: The whole module should be 7");
    expect(events).not.toContain("each on the line");
    await untilOver(taken.body.session_id);
    github.pulls.delete(13);
  }, 120_000);

  test("a protected branch is refused as the branch that would be pushed, by every way to push", async () => {
    const checkout = join(projectsDir, ws, project);
    const current = git(checkout, "branch", "--show-current").trim();
    const protect = async (branch: string) => {
      const yaml = `version: 1\ngit:\n  protectedBranches: ["${branch}"]\n`;
      const put = await call(`/api/workspaces/${ws}/policy`, { method: "PUT", json: { yaml } });
      expect(put.status, put.text).toBe(200);
    };
    const push = (json: unknown) =>
      call(`/api/workspaces/${ws}/projects/${project}/git/push`, { method: "POST", json });
    git(checkout, "checkout", "-q", "-b", "release");
    try {
      // Nobody named a branch, so it is the one checked out that goes, not the default one.
      await protect("release");
      const pushed = await push({ connection_id: connection });
      expect(pushed.status, pushed.text).toBe(451);
      expect(pushed.text).toContain("git.protectedBranches");
      // Opening a pull request pushes first, and that push is a push.
      const opened = await call(`/api/workspaces/${ws}/projects/${project}/pull-request`, {
        method: "POST",
        json: { connection_id: connection, title: "around the back" },
      });
      expect(opened.status, opened.text).toBe(451);
      expect(git(github.bare, "branch", "--list", "release").trim()).toBe("");
      // And the default branch being protected says nothing about this one.
      await protect(current);
      const allowed = await push({ connection_id: connection });
      expect(allowed.status, allowed.text).toBe(200);
    } finally {
      await call(`/api/workspaces/${ws}/policy`, { method: "PUT", json: { yaml: "" } });
      git(checkout, "checkout", "-q", current);
    }
  }, 120_000);

  test("a pull request whose branch is not here is refused, not faked", async () => {
    github.pulls.set(9, {
      number: 9,
      title: "From somewhere else",
      branch: "someone-elses/branch",
      sha: "0".repeat(40),
      comments: [{ id: 31, path: "README.md", line: 1, body: "please", author: "wren" }],
    });
    const refused = (await call(
      `/api/workspaces/${ws}/projects/${project}/pull-requests/9/address`,
      { method: "POST", json: { connection_id: connection } },
    )) as { status: number; text: string };
    expect(refused.status).toBe(422);
    expect(refused.text).toContain("someone-elses/branch");
  }, 120_000);
});
