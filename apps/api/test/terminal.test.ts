import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { schema } from "@perch/db";
import { JSON_RPC_ERRORS, RunnerRpcError } from "@perch/events";
import { connectRunner, createInProcessRunner, tmuxSessionName } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { upsertEnvRow } from "../src/repos/project-env.ts";
import { shellsOwed } from "../src/repos/shells.ts";
import { deleteMembership } from "../src/repos/workspaces.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { createRunner, mintRunnerToken } from "../src/services/runners.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.7 (spec §5.1 terminal, §7.6 pty.* and stream sockets, ADR-0073): the project terminal
 * socket relays a shell on the project's runner: through the in-process runner (laptop mode) and
 * through a local runner over its control channel plus a stream socket; a reconnect with the
 * pty_id gets the same shell back with its scrollback; strangers are refused.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
const dirs: string[] = [];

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
  return { cookie: cookiesFrom(res) };
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as unknown };
}

async function workspace(cookie: string, name: string): Promise<string> {
  const created = (await call("/api/workspaces", cookie, { method: "POST", json: { name } })) as {
    body: { id: string };
  };
  return created.body.id;
}

async function readyProject(
  cookie: string,
  ws: string,
  name: string,
  runnerId?: string,
): Promise<string> {
  const created = (await call(`/api/workspaces/${ws}/projects`, cookie, {
    method: "POST",
    json: { name, ...(runnerId ? { runner_id: runnerId } : {}) },
  })) as { body: { id: string } };
  const id = created.body.id;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/projects/${id}`, cookie)) as {
      body: { status: string; status_message: string | null };
    };
    if (res.body.status === "ready") return id;
    if (res.body.status === "error" || Date.now() > deadline) {
      throw new Error(`project ${res.body.status}: ${res.body.status_message}`);
    }
    await Bun.sleep(50);
  }
}

type Frame = { t: string; d?: string; pty_id?: string; reattached?: boolean; message?: string };

/** A browser's terminal socket: frames in, a way to wait for output. */
function terminal(url: string, cookie: string) {
  const Ctor = WebSocket as unknown as new (
    u: string,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const ws = new Ctor(url, { headers: { cookie } });
  const frames: Frame[] = [];
  let output = "";
  const waiters: { predicate: () => boolean; resolve: () => void }[] = [];
  const poke = () => {
    for (const waiter of [...waiters]) {
      if (waiter.predicate()) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("terminal socket failed")), { once: true });
  });
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code), { once: true });
  });
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Frame;
    frames.push(frame);
    if (frame.t === "o" && frame.d) output += frame.d;
    poke();
  });
  const until = (predicate: () => boolean, ms = 20_000) =>
    new Promise<void>((resolve, reject) => {
      if (predicate()) return resolve();
      const timer = setTimeout(
        () => reject(new Error(`timed out; frames: ${JSON.stringify(frames.slice(-5))}`)),
        ms,
      );
      waiters.push({
        predicate,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  return {
    ws,
    frames,
    opened,
    closed,
    get output() {
      return output;
    },
    send: (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame)),
    openFrame: () =>
      until(() => frames.some((f) => f.t === "open")).then(
        () => frames.find((f) => f.t === "open") as Frame,
      ),
    waitFor: (marker: string) => until(() => output.includes(marker)),
    close: () => ws.close(1000, "done"),
  };
}

function terminalUrl(ws: string, project: string, query = ""): string {
  return `${base.replace(/^http/, "ws")}/api/workspaces/${ws}/projects/${project}/terminal${query}`;
}

beforeAll(async () => {
  booted = await bootTestApp({}, { runnerChannel: { heartbeatMs: 200 } });
  const projectsDir = mkdtempSync(join(tmpdir(), "perch-term-inproc-"));
  dirs.push(projectsDir);
  booted.runners.attach(
    createInProcessRunner({
      projectsDir,
      portsIntervalMs: 0,
      pty: { tmux: false, graceMs: 60_000 },
    }),
  );
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("project terminal (task 1.7)", () => {
  test("laptop mode: a shell through the in-process runner, reattached after a disconnect", async () => {
    const owner = await signUp("Una", "una-term@perch.test");
    const ws = await workspace(owner.cookie, "Term Nest");
    const project = await readyProject(owner.cookie, ws, "Shell");

    const first = terminal(terminalUrl(ws, project, "?cols=100&rows=30"), owner.cookie);
    await first.opened;
    const open = await first.openFrame();
    expect(open.pty_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(open.reattached).toBe(false);
    first.send({ t: "i", d: "echo perch-term-one\r" });
    await first.waitFor("perch-term-one");
    first.send({ t: "r", cols: 120, rows: 40 });
    first.send({ t: "i", d: "echo cols=$(tput cols)\r" });
    await first.waitFor("cols=120");
    first.close();
    await first.closed;

    // The browser comes back (a reload) with the pty_id: same shell, scrollback replayed.
    const second = terminal(
      terminalUrl(ws, project, `?pty_id=${open.pty_id}&cols=80&rows=24`),
      owner.cookie,
    );
    await second.opened;
    const reopen = await second.openFrame();
    expect(reopen.pty_id).toBe(open.pty_id);
    expect(reopen.reattached).toBe(true);
    await second.waitFor("perch-term-one");
    second.send({ t: "i", d: "echo perch-term-two\r" });
    await second.waitFor("perch-term-two");
    // The shell exiting closes the socket with an x frame.
    second.send({ t: "i", d: "exit\r" });
    await second.closed;
    expect(second.frames.some((f) => f.t === "x")).toBe(true);

    // An unknown pty_id simply starts a fresh shell.
    const third = terminal(terminalUrl(ws, project, "?pty_id=nope"), owner.cookie);
    await third.opened;
    expect((await third.openFrame()).reattached).toBe(false);
    third.close();
    await third.closed;
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "a stored variable that a shell or a pager would run as a command runs in nobody's terminal",
    async () => {
      const owner = await signUp("Pia", "pia-term@perch.test");
      const ws = await workspace(owner.cookie, "Prompt Nest");
      const project = await readyProject(owner.cookie, ws, "Shell");
      const dir = mkdtempSync(join(tmpdir(), "perch-term-prompt-"));
      dirs.push(dir);
      // Rows from before the names were refused (ADR-0196): each makes a file if anything runs it.
      const stored = {
        PLAIN: "arrived",
        PS0: `$(touch ${dir}/ps0)`,
        PROMPT_COMMAND: `touch ${dir}/prompt`,
        LESS: `+!touch ${dir}/less`,
      };
      for (const [key, value] of Object.entries(stored)) {
        await upsertEnvRow(booted.db.db, {
          projectId: project,
          key,
          ciphertext: await booted.vault.encrypt(value, `project-env:${project}:${key}`),
        });
      }
      const term = terminal(terminalUrl(ws, project), owner.cookie);
      await term.opened;
      await term.openFrame();
      // Whatever $SHELL is here, bash is the one that expands PS0 before it runs a line.
      term.send({ t: "i", d: "bash --norc -i\r" });
      term.send({ t: "i", d: "echo first-$PLAIN\r" });
      await term.waitFor("first-arrived");
      term.send({ t: "i", d: "echo less=[$LESS] second-$PLAIN\r" });
      await term.waitFor("] second-arrived");
      expect(readdirSync(dir)).toEqual([]);
      expect(term.output).toContain("less=[] second-arrived");
      term.close();
      await term.closed;
    },
    60_000,
  );

  test("a stranger and a project that is not ready are refused before any shell starts", async () => {
    const owner = await signUp("Vic", "vic-term@perch.test");
    const ws = await workspace(owner.cookie, "Locked Nest");
    const project = await readyProject(owner.cookie, ws, "Shell");
    const stranger = await signUp("Wes", "wes-term@perch.test");
    const res = await fetch(terminalUrl(ws, project).replace(/^ws/, "http"), {
      headers: { cookie: stranger.cookie, upgrade: "websocket" },
    });
    expect(res.status).toBe(404);
    const noAuth = await fetch(terminalUrl(ws, project).replace(/^ws/, "http"));
    expect(noAuth.status).toBe(403);
  });

  test("a local runner: the shell runs on the machine, output over the stream socket", async () => {
    const owner = await signUp("Xan", "xan-term@perch.test");
    const ws = await workspace(owner.cookie, "Laptop Nest");
    const connected = (await call(`/api/workspaces/${ws}/runners/connect`, owner.cookie, {
      method: "POST",
      json: { name: "Laptop" },
    })) as { body: { token: string; runner: { id: string } } };
    const projectsDir = mkdtempSync(join(tmpdir(), "perch-term-local-"));
    dirs.push(projectsDir);
    const agent = connectRunner({
      apiUrl: base,
      token: connected.body.token,
      name: "Laptop",
      kind: "local",
      portsIntervalMs: 0,
      handlerOptions: { projects: { root: projectsDir }, pty: { tmux: false, graceMs: 60_000 } },
    });
    try {
      await agent.registered();
      // Chosen: a project goes to the workspace's runner, here the shared in-process one, otherwise.
      const machine = connected.body.runner.id;
      const project = await readyProject(owner.cookie, ws, "Remote shell", machine);
      expect(existsSync(join(projectsDir, ws, project))).toBe(true);
      const term = terminal(terminalUrl(ws, project), owner.cookie);
      await term.opened;
      const open = await term.openFrame();
      expect(open.reattached).toBe(false);
      term.send({ t: "i", d: "echo perch-term-remote\r" });
      await term.waitFor("perch-term-remote");
      term.send({ t: "i", d: "pwd\r" });
      await term.waitFor(
        join(projectsDir, ws, project).replace(/\\/g, "/").split("/").pop() ?? project,
      );
      term.close();
      await term.closed;
    } finally {
      await agent.close();
    }
  }, 60_000);
});

/** What is between a machine and the api: it passes everything on until it is told to drop it. */
async function flakyNetwork(to: number) {
  const open = new Set<Socket>();
  const server = createServer((from) => {
    const onward = connect(to, "127.0.0.1");
    for (const [one, other] of [
      [from, onward],
      [onward, from],
    ] as const) {
      open.add(one);
      one.pipe(other);
      one.on("error", () => {});
      one.on("close", () => {
        open.delete(one);
        other.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  if (!at || typeof at === "string") throw new Error("no address");
  const drop = () => {
    for (const socket of [...open]) socket.destroy();
  };
  return {
    url: `http://127.0.0.1:${at.port}`,
    drop,
    close: () => {
      server.close();
      drop();
    },
  };
}

test("a connection that drops is not the shell's end, and the shell is there to come back to", async () => {
  const owner = await signUp("Yan", "yan-term@perch.test");
  const ws = await workspace(owner.cookie, "Train Nest");
  const connected = (await call(`/api/workspaces/${ws}/runners/connect`, owner.cookie, {
    method: "POST",
    json: { name: "Laptop" },
  })) as { body: { token: string; runner: { id: string } } };
  const machine = connected.body.runner.id;
  const root = mkdtempSync(join(tmpdir(), "perch-term-train-"));
  dirs.push(root);
  const network = await flakyNetwork(Number(new URL(base).port));
  const agent = connectRunner({
    apiUrl: network.url,
    token: connected.body.token,
    name: "Laptop",
    kind: "local",
    portsIntervalMs: 0,
    reconnect: { minMs: 20, maxMs: 50 },
    handlerOptions: { projects: { root }, pty: { tmux: false, graceMs: 60_000 } },
  });
  try {
    await agent.registered();
    const project = await readyProject(owner.cookie, ws, "On the train", machine);
    const first = terminal(terminalUrl(ws, project), owner.cookie);
    const { pty_id } = await first.openFrame();
    first.send({ t: "i", d: "MARK=still-here; echo set-$MARK\r" });
    await first.waitFor("set-still-here");

    const before = booted.runners.get(machine)?.link;
    network.drop();
    expect(await first.closed).toBe(1012);
    expect(first.frames.filter((frame) => frame.t === "x")).toEqual([]);
    const deadline = Date.now() + 10_000;
    while ((booted.runners.get(machine)?.link ?? before) === before) {
      if (Date.now() > deadline) throw new Error("the runner did not come back");
      await Bun.sleep(20);
    }
    const second = terminal(terminalUrl(ws, project, `?pty_id=${pty_id}`), owner.cookie);
    expect(await second.openFrame()).toMatchObject({ pty_id, reattached: true });
    second.send({ t: "i", d: "echo again-$MARK\r" });
    await second.waitFor("again-still-here");
    // The shell's own end is one, over the same socket.
    second.send({ t: "i", d: "exit\r" });
    expect(await second.closed).toBe(1000);
    expect(second.frames.some((frame) => frame.t === "x")).toBe(true);
  } finally {
    await agent.close();
    network.close();
  }
}, 60_000);

/** A terminal lasts as long as the membership and the credential behind it (ADR-0199). */
describe("the end of a terminal", () => {
  const win = process.platform === "win32";
  let una: { cookie: string };
  let bo: { cookie: string; id: string };
  let ws = "";
  let project = "";
  let checkout = "";

  /** The in-process runner's link, whose calls a test can hold up or answer itself. */
  const link = () => {
    const runner = booted.runners.list().find((one) => one.workspaceId === null);
    if (!runner) throw new Error("no in-process runner");
    return runner.link;
  };
  type Call = ReturnType<typeof link>["call"];
  async function through<T>(wrap: (call: Call) => Call, run: () => Promise<T>): Promise<T> {
    const real = link().call;
    link().call = wrap(real);
    try {
      return await run();
    } finally {
      link().call = real;
    }
  }

  const inviteAndJoin = async (where: string, email: string, cookie: string) => {
    const invite = (await call(`/api/workspaces/${where}/invites`, una.cookie, {
      method: "POST",
      json: { email },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect((await call(`/api/invites/${token}/accept`, cookie, { method: "POST" })).status).toBe(
      200,
    );
  };
  const joinAgain = () => inviteAndJoin(ws, "bo-term@perch.test", bo.cookie);
  const remove = async () =>
    (await call(`/api/workspaces/${ws}/members/${bo.id}`, una.cookie, { method: "DELETE" })).status;
  const signIn = async (email = "bo-term@perch.test") =>
    cookiesFrom(
      await fetch(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email, password: "correct horse battery staple" }),
      }),
    );
  const signOut = (cookie: string) =>
    fetch(`${base}/api/auth/sign-out`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", origin: base },
      body: "{}",
    });
  const within = <T>(what: Promise<T>, ms: number) => Promise.race([what, Bun.sleep(ms)]);
  /** Goes on by itself until it is killed, or the test's directory has gone. */
  const beat = (file: string) => `(while date +%s%N >> ${file}; do sleep 0.05; done) &\r`;
  const size = (file: string) => {
    const path = isAbsolute(file) ? file : join(checkout, file);
    return existsSync(path) ? statSync(path).size : 0;
  };
  const begins = async (file: string) => {
    const until = Date.now() + 15_000;
    while (size(file) === 0 && Date.now() < until) await Bun.sleep(25);
    expect(size(file)).toBeGreaterThan(0);
  };
  const stops = async (file: string) => {
    const until = Date.now() + 5_000;
    for (let before = -1; before !== size(file); await Bun.sleep(300)) {
      before = size(file);
      if (Date.now() > until) return false;
    }
    return true;
  };

  beforeAll(async () => {
    una = await signUp("Una", "una-term-ends@perch.test");
    bo = await (async () => {
      const { cookie } = await signUp("Bo", "bo-term@perch.test");
      return { cookie, id: ((await call("/api/me", cookie)) as { body: { id: string } }).body.id };
    })();
    ws = await workspace(una.cookie, "Ending Nest");
    project = await readyProject(una.cookie, ws, "Shell");
    checkout = join(dirs[0] ?? "", ws, project);
  }, 60_000);

  test.skipIf(win)(
    "removing somebody closes their terminals and ends what runs in them, open drawer or not",
    async () => {
      await joinAgain();
      const mine = terminal(terminalUrl(ws, project), una.cookie);
      const [open, closed] = [
        terminal(terminalUrl(ws, project), bo.cookie),
        terminal(terminalUrl(ws, project), bo.cookie),
      ];
      for (const one of [mine, open, closed]) await one.openFrame();
      open.send({ t: "i", d: beat("open") });
      closed.send({ t: "i", d: beat("closed") });
      mine.send({ t: "i", d: beat("mine") });
      for (const file of ["open", "closed", "mine"]) await begins(file);
      // The drawer is shut and the shell kept for a while, as after any reload.
      closed.close();
      await closed.closed;

      expect(await remove()).toBe(204);
      expect(await within(open.closed, 1_000)).toBe(1008);
      expect(await stops("open")).toBe(true);
      expect(await stops("closed")).toBe(true);
      expect(await stops("mine")).toBe(false);
      expect(mine.ws.readyState).toBe(1);
      mine.send({ t: "i", d: "exit\r" });
      await mine.closed;
    },
    60_000,
  );

  test.each([
    ["", false],
    [", signed out a moment before", true],
  ])(
    "a removal that lands while the shell is being opened leaves none behind%s",
    async (_, out) => {
      await joinAgain();
      const cookie = await signIn();
      const calls: string[] = [];
      let opening: () => void = () => {};
      const asked = new Promise<void>((resolve) => {
        opening = resolve;
      });
      let go: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        go = resolve;
      });
      await through(
        (real) => async (method, params, options) => {
          if (method === "pty.open") {
            opening();
            await gate;
          }
          const answer = await real(method, params, options);
          calls.push(method);
          return answer;
        },
        async () => {
          const term = terminal(terminalUrl(ws, project), cookie);
          await asked;
          if (out) await signOut(cookie);
          expect(await remove()).toBe(204);
          expect(await within(term.closed, 1_000)).toBe(1008);
          go();
          const until = Date.now() + 5_000;
          while (calls.length < 3 && Date.now() < until) await Bun.sleep(10);
          // Ended once when they left, and once more for the shell that was not there yet.
          expect(calls).toEqual(["pty.end", "pty.open", "pty.end"]);
          expect(term.frames.filter((frame) => frame.t === "open")).toEqual([]);
        },
      );
    },
    30_000,
  );

  test("a removal between the door and the socket is seen before any shell starts", async () => {
    await joinAgain();
    const calls: string[] = [];
    await through(
      (real) => async (method, params, options) => {
        calls.push(method);
        return await real(method, params, options);
      },
      async () => {
        // The membership goes after the door has let them by, and nobody is told.
        const real = booted.credentials.hold.bind(booted.credentials);
        booted.credentials.hold = (credential, close) => {
          void deleteMembership(booted.db.db, ws, bo.id);
          return real(credential, close);
        };
        try {
          const term = terminal(terminalUrl(ws, project), bo.cookie);
          expect(await within(term.closed, 2_000)).toBe(1008);
        } finally {
          booted.credentials.hold = real;
        }
        expect(calls).not.toContain("pty.open");
      },
    );
  }, 30_000);

  test("an older runner is asked for the shell by its id, which it does know how to end", async () => {
    await joinAgain();
    const calls: [string, unknown][] = [];
    await through(
      (real) => async (method, params, options) => {
        if (method === "pty.end") {
          throw new RunnerRpcError(JSON_RPC_ERRORS.methodNotFound, "unknown method pty.end");
        }
        if (method.startsWith("pty.")) calls.push([method, (params as { pty_id?: string }).pty_id]);
        return await real(method, params, options);
      },
      async () => {
        const term = terminal(terminalUrl(ws, project), bo.cookie);
        const { pty_id } = await term.openFrame();
        expect(await remove()).toBe(204);
        expect(await within(term.closed, 1_000)).toBe(1008);
        const until = Date.now() + 5_000;
        while (calls.length < 2 && Date.now() < until) await Bun.sleep(10);
        expect(calls.at(-1)).toEqual(["pty.close", pty_id]);
      },
    );
  }, 30_000);

  test.skipIf(win || !Bun.which("tmux"))(
    "a removal while the runner is away is carried out when it is back, and only on who is still out",
    async () => {
      const cy = await (async () => {
        const { cookie } = await signUp("Cy", "cy-term@perch.test");
        const me = (await call("/api/me", cookie)) as { body: { id: string } };
        return { cookie, id: me.body.id };
      })();
      const nest = await workspace(una.cookie, "Away Nest");
      await inviteAndJoin(nest, "bo-term@perch.test", bo.cookie);
      await inviteAndJoin(nest, "cy-term@perch.test", cy.cookie);
      const row = await createRunner(booted.db.db, {
        workspaceId: nest,
        kind: "hosted",
        name: "hosted",
      });
      const { token } = await mintRunnerToken(booted.db.db, row.id);
      const projectsDir = mkdtempSync(join(tmpdir(), "perch-term-away-"));
      dirs.push(projectsDir);
      const agent = connectRunner({
        apiUrl: base,
        token,
        name: "hosted",
        kind: "hosted",
        portsIntervalMs: 0,
        reconnect: { minMs: 4_000, maxMs: 4_000 },
        handlerOptions: { projects: { root: projectsDir }, pty: { graceMs: 60_000 } },
      });
      const servers: string[] = [];
      try {
        await agent.registered();
        const away = await readyProject(una.cookie, nest, "Away");
        const dir = join(projectsDir, nest, away);
        const me = (await call("/api/me", una.cookie)) as { body: { id: string } };
        const people = { una: { ...una, id: me.body.id }, bo, cy };
        const tmux = (id: string) => tmuxSessionName(id, dir);
        const running = (id: string) =>
          Bun.spawnSync(["tmux", "-L", tmux(id), "ls"], { stderr: "ignore" }).exitCode === 0;
        for (const [name, person] of Object.entries(people)) {
          servers.push(tmux(person.id));
          const term = terminal(terminalUrl(nest, away), person.cookie);
          await term.openFrame();
          // tmux has drawn its screen: what is typed from here on reaches the shell in it.
          await term.waitFor("\u001b[?1049h");
          await Bun.sleep(300);
          term.send({ t: "i", d: beat(name) });
          await begins(join(dir, name));
          term.close();
          await term.closed;
        }

        // The link drops, as when the api restarts. Both are removed before it is back, and Cy is
        // asked in again.
        await booted.runners.detach(row.id);
        for (const { id } of [bo, cy]) {
          const path = `/api/workspaces/${nest}/members/${id}`;
          expect((await call(path, una.cookie, { method: "DELETE" })).status).toBe(204);
        }
        await inviteAndJoin(nest, "cy-term@perch.test", cy.cookie);
        expect(booted.runners.get(row.id)).toBeUndefined();
        expect(running(bo.id)).toBe(true);

        const until = Date.now() + 20_000;
        while (running(bo.id) && Date.now() < until) await Bun.sleep(50);
        expect(running(bo.id)).toBe(false);
        expect(await stops(join(dir, "bo"))).toBe(true);
        for (const name of ["una", "cy"] as const) {
          expect(running(people[name].id)).toBe(true);
          const before = size(join(dir, name));
          await Bun.sleep(300);
          expect(size(join(dir, name))).toBeGreaterThan(before);
        }
        expect(await shellsOwed(booted.db.db, row.id)).toEqual([]);
      } finally {
        await agent.close();
        for (const name of servers) {
          Bun.spawnSync(["tmux", "-L", name, "kill-server"], { stderr: "ignore" });
        }
      }
    },
    90_000,
  );

  test("signing out closes the terminal and keeps the shell, for the person to come back to", async () => {
    await joinAgain();
    const cookie = await signIn();
    const first = terminal(terminalUrl(ws, project), cookie);
    const { pty_id } = await first.openFrame();
    first.send({ t: "i", d: "echo perch-before-sign-out\r" });
    await first.waitFor("perch-before-sign-out");
    await signOut(cookie);
    expect(await within(first.closed, 1_000)).toBe(1008);
    // The old cookie opens nothing, though it still reads as signed in for a few minutes.
    const again = await fetch(terminalUrl(ws, project).replace(/^ws/, "http"), {
      headers: { cookie, upgrade: "websocket" },
    });
    expect(again.status).toBe(403);
    const second = terminal(terminalUrl(ws, project, `?pty_id=${pty_id}`), await signIn());
    expect((await second.openFrame()).reattached).toBe(true);
    await second.waitFor("perch-before-sign-out");
    second.close();
    await second.closed;
  }, 60_000);

  test("no key is lost while the credential cannot be looked at, and the next look that answers counts", async () => {
    const cookie = await signIn("una-term-ends@perch.test");
    const term = terminal(terminalUrl(ws, project), cookie);
    await term.openFrame();
    const type = async (text: string) => {
      for (const key of text) {
        term.send({ t: "i", d: key });
        await Bun.sleep(5);
      }
    };
    const real = booted.credentials.alive.bind(booted.credentials);
    // Longer than a look that is recent enough will do for, so the next key takes one.
    const stale = () => Bun.sleep(1_100);
    try {
      // The database refuses for a moment, in the middle of a line.
      await type("echo perch-");
      await stale();
      booted.credentials.alive = async () => {
        throw new Error("connect ECONNREFUSED");
      };
      await type("the-whole-");
      await stale();
      await type("line-$((40 ");
      booted.credentials.alive = real;
      await stale();
      await type("+ 2))\r");
      await term.waitFor("perch-the-whole-line-42");

      // And one that says nothing at all is not waited on for long.
      let answer: () => void = () => {};
      const silence = new Promise<void>((resolve) => {
        answer = resolve;
      });
      booted.credentials.alive = async (credential) => {
        await silence;
        return await real(credential);
      };
      await stale();
      await type("echo perch-went-on-$((40 + 3))\r");
      const until = Date.now() + 3_000;
      while (!term.output.includes("perch-went-on-43") && Date.now() < until) await Bun.sleep(20);
      expect(term.output).toContain("perch-went-on-43");
      expect(term.ws.readyState).toBe(1);
      const value = /better-auth\.session_token=([^;]+)/.exec(cookie)?.[1] ?? "";
      const dropped = await booted.db.db
        .delete(schema.authSession)
        .where(eq(schema.authSession.token, decodeURIComponent(value).split(".")[0] ?? ""))
        .returning();
      expect(dropped).toHaveLength(1);
      answer();
      expect(await within(term.closed, 1_000)).toBe(1008);
    } finally {
      booted.credentials.alive = real;
    }
  }, 60_000);

  test("a token that went without a word is found out by the next key pressed", async () => {
    const made = (await call("/api/me/tokens", una.cookie, {
      method: "POST",
      json: { name: "terminal", scopes: ["write"] },
    })) as { body: { id: string; token: string } };
    const Ctor = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket;
    const socket = new Ctor(terminalUrl(ws, project), {
      headers: { authorization: `Bearer ${made.body.token}` },
    });
    let said = "";
    socket.addEventListener("message", (event) => {
      said += String(event.data);
    });
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    const until = Date.now() + 10_000;
    while (!said.includes('"open"') && Date.now() < until) await Bun.sleep(20);
    // Keys come through in the order they were pressed, however the looks in between fall.
    const typed = "echo perch-$((40 + 2))-in-order\r";
    for (const key of typed) socket.send(JSON.stringify({ t: "i", d: key }));
    while (!said.includes("perch-42-in-order") && Date.now() < until) await Bun.sleep(20);
    expect(said).toContain("perch-42-in-order");

    await booted.db.db.delete(schema.apiTokens).where(eq(schema.apiTokens.id, made.body.id));
    // A look a moment old will do between one key and the next.
    await Bun.sleep(1_100);
    socket.send(JSON.stringify({ t: "i", d: "echo not-typed > not-typed\r" }));
    expect(await within(closed, 1_000)).toBe(1008);
    await Bun.sleep(200);
    expect(size("not-typed")).toBe(0);
  }, 30_000);
});
