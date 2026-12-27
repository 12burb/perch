import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerNotification, RunnerStream } from "@perch/events";
import {
  PtyManager,
  shellCommand,
  shellEnv,
  stripTerminalQueries,
  tmux,
  tmuxServersAtWork,
  tmuxSessionName,
} from "../src/pty.ts";
import { createStreamPair } from "../src/streams.ts";
import { removeTree } from "./helpers/tmp.ts";

/**
 * Task 1.7: a shell per pty_id behind a stream token; output on the stream, input from it; a
 * detached shell survives for the grace period and a reopen with its pty_id reattaches with the
 * scrollback replayed; exit is reported; tmux sessions are named for the person and directory.
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const ctx = { workspace_id: WS, user_id: USER, cap: "test" } as const;
const win = process.platform === "win32";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "perch-pty-"));
});
afterAll(() => removeTree(root));

/** Collects a stream's output and resolves once a marker shows up. */
function tap(stream: RunnerStream) {
  let output = "";
  const waiters: { marker: string; resolve: () => void }[] = [];
  stream.onMessage((data) => {
    output += data;
    for (const waiter of [...waiters]) {
      if (output.includes(waiter.marker)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  });
  return {
    get output() {
      return output;
    },
    waitFor: (marker: string, ms = 20_000) =>
      new Promise<void>((resolve, reject) => {
        if (output.includes(marker)) return resolve();
        const timer = setTimeout(() => reject(new Error(`no "${marker}" in:\n${output}`)), ms);
        waiters.push({
          marker,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      }),
  };
}

describe("shells on a runner (task 1.7)", () => {
  test("open, talk, resize, detach, reattach with scrollback, close", async () => {
    const notifications: RunnerNotification[] = [];
    const manager = new PtyManager({
      root,
      tmux: false,
      graceMs: 60_000,
      notify: (n) => notifications.push(n),
    });
    try {
      const opened = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
      expect(opened.pty_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(opened.reattached).toBe(false);
      const first = createStreamPair();
      expect(manager.attachToken(opened.stream_token, first.b)).toBe(true);
      // A token is single-use.
      expect(manager.attachToken(opened.stream_token, createStreamPair().b)).toBe(false);
      const out = tap(first.a);
      first.a.send("echo perch-pty-one\r");
      await out.waitFor("perch-pty-one");
      expect(manager.resize(opened.pty_id, 120, 40)).toBe(true);
      expect(manager.write(opened.pty_id, "echo perch-pty-two\r")).toBe(true);
      await out.waitFor("perch-pty-two");

      // Detach: the shell stays for the grace period; reopening with the id reattaches and replays.
      first.a.close();
      await Bun.sleep(50);
      expect(manager.has(opened.pty_id)).toBe(true);
      const again = await manager.open({
        ...ctx,
        cols: 100,
        rows: 30,
        cwd: ".",
        user: USER,
        pty_id: opened.pty_id,
      });
      expect(again.pty_id).toBe(opened.pty_id);
      expect(again.reattached).toBe(true);
      const second = createStreamPair();
      const replay = tap(second.a);
      expect(manager.attachToken(again.stream_token, second.b)).toBe(true);
      await replay.waitFor("perch-pty-one", 5_000);
      await replay.waitFor("perch-pty-two", 5_000);
      second.a.send("echo perch-pty-three\r");
      await replay.waitFor("perch-pty-three");

      expect(manager.close(opened.pty_id)).toBe(true);
      expect(manager.has(opened.pty_id)).toBe(false);
      expect(second.a.closed).toBe(true);
      expect(manager.write(opened.pty_id, "x")).toBe(false);

      // A shell that exits on its own says so.
      const exiting = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
      const stream = createStreamPair();
      manager.attachToken(exiting.stream_token, stream.b);
      stream.a.send("exit\r");
      const exited = () =>
        notifications.find(
          (n) =>
            n.method === "pty.exit" && (n.params as { pty_id: string }).pty_id === exiting.pty_id,
        );
      const deadline = Date.now() + 20_000;
      while (!exited() && Date.now() < deadline) await Bun.sleep(50);
      expect(exited()?.params).toMatchObject({ pty_id: exiting.pty_id });
      expect(manager.has(exiting.pty_id)).toBe(false);
      expect(stream.a.closed).toBe(true);
    } finally {
      manager.closeAll();
    }
  }, 60_000);

  test("two tabs on one shell both see it and both type in it, and it waits for the last to go", async () => {
    const manager = new PtyManager({
      root,
      tmux: false,
      graceMs: 300,
      ...(win ? {} : { shell: "/bin/sh" }),
    });
    // Typed in a way that only the shell's own answer reads `from-1`.
    const say = (n: number) => (win ? `echo from-^${n}\r` : `echo from-$((${n}))\r`);
    const at = { ...ctx, cols: 80, rows: 24, cwd: ".", user: USER };
    const attached = async (pty_id?: string) => {
      const opened = await manager.open({ ...at, ...(pty_id ? { pty_id } : {}) });
      const pair = createStreamPair();
      const out = tap(pair.a);
      expect(manager.attachToken(opened.stream_token, pair.b)).toBe(true);
      return { pty_id: opened.pty_id, stream: pair.a, out };
    };
    try {
      const first = await attached();
      const second = await attached(first.pty_id);
      expect(second.pty_id).toBe(first.pty_id);
      expect(first.stream.closed).toBe(false);
      first.stream.send(say(1));
      second.stream.send(say(2));
      for (const { out } of [first, second]) {
        await out.waitFor("from-1");
        await out.waitFor("from-2");
      }
      // What a program asks the terminal gets one answer: a second is typed into whatever runs next.
      // (Windows' own console answers it, and no terminal ever hears of it.)
      if (!win) {
        first.stream.send("printf 'asked\\033[6n-%s' $((3))\r");
        for (const { out } of [first, second]) await out.waitFor("-3");
        expect(first.out.output).toContain("asked-3");
        expect(second.out.output).toContain("asked\u001b[6n-3");
      }
      second.stream.close();
      await Bun.sleep(500);
      expect(manager.has(first.pty_id)).toBe(true);
      first.stream.send("exit\r");
      const deadline = Date.now() + 10_000;
      while (!first.stream.closed && Date.now() < deadline) await Bun.sleep(20);
      // Closed by the shell's end, which is what tells it from a connection that was cut.
      expect([first.stream.closed, first.stream.ended]).toEqual([true, true]);
    } finally {
      manager.closeAll();
    }
  }, 30_000);

  test("a shell whose stream never arrives ends with the grace period, and is not held for good", async () => {
    // The api went away between asking for the shell and pairing the socket for it.
    const manager = new PtyManager({
      root,
      tmux: false,
      graceMs: 300,
      streams: { open: () => Promise.reject(new Error("stream socket closed")) },
    });
    try {
      const { pty_id } = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
      expect(manager.has(pty_id)).toBe(true);
      const deadline = Date.now() + 5_000;
      while (manager.size > 0 && Date.now() < deadline) await Bun.sleep(20);
      expect(manager.size).toBe(0);
    } finally {
      manager.closeAll();
    }
  }, 20_000);

  test("someone else's pty_id, or one from another directory, starts a fresh shell", async () => {
    const manager = new PtyManager({ root, tmux: false, graceMs: 60_000 });
    try {
      const mine = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
      const other = "0190f2d0-0000-7000-8000-0000000000bb";
      const theirs = await manager.open({
        ...ctx,
        cols: 80,
        rows: 24,
        cwd: ".",
        user: other,
        pty_id: mine.pty_id,
      });
      expect(theirs.reattached).toBe(false);
      expect(theirs.pty_id).not.toBe(mine.pty_id);
      mkdirSync(join(root, "elsewhere"), { recursive: true });
      const elsewhere = await manager.open({
        ...ctx,
        cols: 80,
        rows: 24,
        cwd: "elsewhere",
        user: USER,
        pty_id: mine.pty_id,
      });
      expect(elsewhere.reattached).toBe(false);
      expect(elsewhere.pty_id).not.toBe(mine.pty_id);
      const again = await manager.open({
        ...ctx,
        cols: 80,
        rows: 24,
        cwd: ".",
        user: USER,
        pty_id: mine.pty_id,
      });
      expect(again).toMatchObject({ pty_id: mine.pty_id, reattached: true });
    } finally {
      manager.closeAll();
    }
  }, 30_000);

  /** A shell that goes on writing to a file by itself, whether or not anybody is looking. */
  async function beating(manager: PtyManager, file: string, params: { user: string; ws?: string }) {
    const { user, ws = WS } = params;
    const at = { ...ctx, workspace_id: ws, user_id: user, user, cols: 80, rows: 24 };
    const opened = await manager.open({ ...at, cwd: `${ws}/site` });
    const pair = createStreamPair();
    const out = tap(pair.a);
    manager.attachToken(opened.stream_token, pair.b);
    return { ...opened, stream: pair.a, out, file: join(root, ws, "site", file) };
  }
  /** Goes on by itself until it is killed, or the test's directory has gone. */
  const beat = (file: string) => `(while date +%s%N >> ${file}; do sleep 0.05; done) &\r`;
  const size = (path: string) => (existsSync(path) ? statSync(path).size : 0);
  async function goesOn(path: string): Promise<boolean> {
    const before = size(path);
    await Bun.sleep(400);
    return size(path) > before;
  }
  async function begins(path: string): Promise<void> {
    const until = Date.now() + 15_000;
    while (size(path) === 0 && Date.now() < until) await Bun.sleep(25);
    expect(size(path)).toBeGreaterThan(0);
  }

  test.skipIf(win)(
    "ending somebody's shells in a workspace leaves nothing of theirs running there, and everything else (ADR-0199)",
    async () => {
      const [bo, cy] = [crypto.randomUUID(), crypto.randomUUID()];
      const elsewhere = crypto.randomUUID();
      for (const ws of [WS, elsewhere]) mkdirSync(join(root, ws, "site"), { recursive: true });
      const manager = new PtyManager({ root, tmux: false, graceMs: 60_000, shell: "/bin/sh" });
      try {
        const attached = await beating(manager, "attached", { user: bo });
        const left = await beating(manager, "left", { user: bo });
        const cys = await beating(manager, "cys", { user: cy });
        const other = await beating(manager, "other", { user: bo, ws: elsewhere });
        for (const one of [attached, left, cys, other]) {
          one.stream.send(beat(one.file));
          await begins(one.file);
        }
        // One whose drawer is closed: the shell is waiting out its grace period.
        left.stream.close();

        await manager.end({ ...ctx, user_id: bo });
        expect(attached.stream.closed).toBe(true);
        for (const one of [attached, left]) {
          expect(manager.has(one.pty_id)).toBe(false);
          expect(await goesOn(one.file)).toBe(false);
        }
        for (const one of [cys, other]) {
          expect(manager.has(one.pty_id)).toBe(true);
          expect(await goesOn(one.file)).toBe(true);
        }
        // Its id is no way back in, and asking again when there is nothing left is fine.
        await manager.end({ ...ctx, user_id: bo });
        await manager.end({ ...ctx, user_id: cy });
        await manager.end({ ...ctx, workspace_id: elsewhere, user_id: bo });
        expect(manager.size).toBe(0);
        expect(await goesOn(cys.file)).toBe(false);
      } finally {
        manager.closeAll();
      }
    },
    60_000,
  );

  test("work left running in a tmux session counts, and a shell at its prompt does not (ADR-0205)", () => {
    const proc = mkdtempSync(join(tmpdir(), "perch-proc-"));
    const process = (pid: number, name: string, parent: number) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (${name}) S ${parent} ${pid} 0 0`);
    };
    try {
      expect(tmuxServersAtWork(proc)).toBe(0);
      process(1, "docker-init", 0);
      process(7, "bun", 1);
      // Somebody's session with only its shell, and a build outside any session.
      process(20, "tmux: server", 1);
      process(21, "bash", 20);
      process(30, "make (all)", 7);
      expect(tmuxServersAtWork(proc)).toBe(0);
      // One with a command that was still running when its tab was closed.
      process(40, "tmux: server", 1);
      process(41, "bash", 40);
      process(42, "python3", 41);
      expect(tmuxServersAtWork(proc)).toBe(1);
      expect(tmuxServersAtWork(join(proc, "nowhere"))).toBe(0);
    } finally {
      removeTree(proc);
    }
  });

  test.skipIf(!tmux())(
    "the tmux session behind a shell ends with it, even one no runner remembers (ADR-0199)",
    async () => {
      const [bo, cy] = [crypto.randomUUID(), crypto.randomUUID()];
      const cwd = join(root, WS, "site");
      mkdirSync(cwd, { recursive: true });
      const names = [bo, cy].map((user) => tmuxSessionName(user, cwd));
      const listed = (name: string) => Bun.spawnSync(["tmux", "-L", name, "ls"]).exitCode === 0;
      const before = new PtyManager({ root, graceMs: 60_000 });
      try {
        const bos = await beating(before, "bos-tmux", { user: bo });
        const cys = await beating(before, "cys-tmux", { user: cy });
        for (const one of [bos, cys]) {
          await one.out.waitFor("\u001b[?1049h");
          one.stream.send(beat(one.file));
          await begins(one.file);
        }
        // The runner restarts: the shells are gone from its memory and tmux has them still.
        before.closeAll();
        expect(names.map(listed)).toEqual([true, true]);
        expect(await goesOn(bos.file)).toBe(true);

        const after = new PtyManager({ root, graceMs: 60_000 });
        await after.end({ ...ctx, user_id: bo });
        expect(names.map(listed)).toEqual([false, true]);
        expect(await goesOn(bos.file)).toBe(false);
        expect(await goesOn(cys.file)).toBe(true);

        // And one that is attached: the person's screen goes with the session.
        const again = await beating(after, "bos-tmux-again", { user: bo });
        await again.out.waitFor("\u001b[?1049h");
        await after.end({ ...ctx, user_id: bo });
        expect(again.stream.closed).toBe(true);
        expect(names.map(listed)).toEqual([false, true]);
      } finally {
        before.closeAll();
        for (const name of names) Bun.spawnSync(["tmux", "-L", name, "kill-server"]);
      }
    },
    60_000,
  );

  test("terminal queries are dropped from the scrollback so a replay cannot answer them", () => {
    const queries =
      "\u001b[c\u001b[>c\u001b[=c\u001b[6n\u001b[5n\u001b[>q\u001b[?2026$p\u001b[?u\u001bP+q544e\u001b\\\u001b]10;?\u0007\u001b]4;1;?\u001b\\";
    expect(stripTerminalQueries(`a${queries}b`)).toBe("ab");
    // Ordinary control sequences survive: colours, clears, cursor moves, the alternate screen.
    const keep =
      "\u001b[31mred\u001b[0m \u001b[2J\u001b[H\u001b[?1049h\u001b[?25l\u001b]0;title\u0007";
    expect(stripTerminalQueries(keep)).toBe(keep);
  });

  test("a bad cwd and an unknown token are refused; a token expires", async () => {
    const manager = new PtyManager({ root, tmux: false });
    await expect(
      manager.open({ ...ctx, cols: 80, rows: 24, cwd: "missing-dir", user: USER }),
    ).rejects.toThrow(/cwd does not exist/);
    expect(manager.attachToken("nope", createStreamPair().b)).toBe(false);
    expect(manager.resize("nope", 1, 1)).toBe(false);
    expect(manager.close("nope")).toBe(false);
    manager.closeAll();
  });

  test("the shell's environment: PERCH_USER and a home per person, never Perch's own secrets", () => {
    const homes = join(root, "homes");
    const env = shellEnv({ homes }, USER, {
      PATH: "/usr/bin:/bin",
      SHELL: "/bin/sh",
      HOME: "/runner",
      OPENAI_API_KEY: "sk-the-users-own",
      PERCH_RUNNER_TOKEN: "prt_secret",
      PERCH_MASTER_KEY: "master",
      PERCH_SESSION_SECRET: "session",
      PERCH_API_URL: "http://api.internal",
    });
    expect(env).toMatchObject({
      PATH: "/usr/bin:/bin",
      SHELL: "/bin/sh",
      OPENAI_API_KEY: "sk-the-users-own",
      TERM: "xterm-256color",
      PERCH: "1",
      PERCH_USER: USER,
      HOME: join(homes, USER),
    });
    // Where tmux keeps its servers is not a project's to move: ending a session has to find it.
    expect(
      shellEnv({}, USER, { PATH: "/bin" }, { TMUX_TMPDIR: "/elsewhere", DATABASE_URL: "x" }),
    ).toMatchObject({ DATABASE_URL: "x" });
    expect(
      shellEnv({}, USER, { PATH: "/bin" }, { TMUX_TMPDIR: "/elsewhere" }).TMUX_TMPDIR,
    ).toBeUndefined();
    // Blanked, not dropped: the PTY layer merges the runner's real environment underneath.
    const perchKeys = Object.entries(env).filter(([k]) => k.startsWith("PERCH_"));
    expect(perchKeys).toEqual([
      ["PERCH_RUNNER_TOKEN", ""],
      ["PERCH_MASTER_KEY", ""],
      ["PERCH_SESSION_SECRET", ""],
      ["PERCH_API_URL", ""],
      ["PERCH_USER", USER],
    ]);
    expect(existsSync(join(homes, USER))).toBe(true);
    // Without a homes directory (a local runner, laptop mode) the runner's HOME stays.
    expect(shellEnv({}, USER, { HOME: "/me" }).HOME).toBe("/me");
    // A shell of a runner that was started with the token in its real environment never sees it.
    const probe = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "helpers", "pty-env-probe.ts"), root, USER],
      env: { ...process.env, PERCH_RUNNER_TOKEN: "prt_leaked" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    const line =
      probe.stdout
        .toString()
        .split("\n")
        .find((l) => l.startsWith("PROBE ")) ?? "";
    expect(line).toContain(`user=[${USER}]`);
    expect(line).not.toContain("prt_leaked");
  }, 60_000);

  test("the shell command: tmux sessions are named for the person and directory", () => {
    expect(tmuxSessionName(USER, "/p/a")).toBe(tmuxSessionName(USER, "/p/a"));
    expect(tmuxSessionName(USER, "/p/a")).not.toBe(tmuxSessionName(USER, "/p/b"));
    expect(tmuxSessionName(USER, "/p/a")).toMatch(/^perch-[0-9a-f]{12}$/);
    const plain = shellCommand({ tmux: false, shell: "/bin/zsh" }, "/p/a", USER, {
      cols: 80,
      rows: 24,
    });
    expect(plain).toEqual({ file: "/bin/zsh", args: win ? [] : ["-l"] });
    if (tmux()) {
      const viaTmux = shellCommand({}, "/p/a", USER, { cols: 80, rows: 24 });
      expect(viaTmux.file).toBe(tmux() ?? "");
      // A server of its own for the person and directory (-L), so a session starts from its own
      // environment rather than from whoever started a shared server first (ADR-0171).
      expect(viaTmux.args).toEqual([
        "-L",
        tmuxSessionName(USER, "/p/a"),
        "-u",
        "new-session",
        "-A",
        "-s",
        tmuxSessionName(USER, "/p/a"),
        "-x",
        "80",
        "-y",
        "24",
        "-c",
        "/p/a",
        ";",
        "set-option",
        "status",
        "off",
      ]);
    }
  });

  test.skipIf(!tmux())(
    "with tmux, the same person in the same directory gets their session back",
    async () => {
      const manager = new PtyManager({ root, graceMs: 60_000 });
      const name = tmuxSessionName(USER, root);
      try {
        const first = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
        const a = createStreamPair();
        manager.attachToken(first.stream_token, a.b);
        const out = tap(a.a);
        // Keystrokes sent before tmux has drawn its screen are lost: wait for its first redraw.
        await out.waitFor("\u001b[?1049h");
        // State that only this shell process has: proof of the same shell coming back.
        a.a.send("PERCH_TMUX_TEST=alive; echo perch-tmux-marker\r");
        await out.waitFor("perch-tmux-marker");
        // Kill the client PTY (the runner restarting); the tmux session lives on, on its server.
        manager.close(first.pty_id);
        const listed = Bun.spawnSync([
          "tmux",
          "-L",
          name,
          "ls",
          "-F",
          "#{session_name}",
        ]).stdout.toString();
        expect(listed).toContain(name);
        const second = await manager.open({ ...ctx, cols: 80, rows: 24, cwd: ".", user: USER });
        const b = createStreamPair();
        const again = tap(b.a);
        manager.attachToken(second.stream_token, b.b);
        await again.waitFor("\u001b[?1049h");
        b.a.send("echo $PERCH_TMUX_TEST-check\r");
        await again.waitFor("alive-check");
        // The runner stops, and what is in tmux does not: nobody is told that it ended.
        manager.closeAll();
        expect([b.a.closed, b.a.ended]).toEqual([true, false]);
        manager.close(second.pty_id);
      } finally {
        manager.closeAll();
        Bun.spawnSync(["tmux", "-L", name, "kill-server"]);
      }
    },
    60_000,
  );

  test.skipIf(!tmux())(
    "with tmux, two people in two directories get two servers, and each shell has its own HOME",
    async () => {
      // tmux copies the environment of whoever starts its server, once, and every session on that
      // server starts from it: one shared server gave the second person the first one's HOME,
      // PERCH_USER and project environment (ADR-0171).
      const homes = join(root, "homes");
      const dirs = [join(root, "one"), join(root, "two")];
      for (const dir of dirs) mkdirSync(dir, { recursive: true });
      const manager = new PtyManager({ root, homes, graceMs: 60_000 });
      const people = [
        { user: USER, cwd: dirs[0] ?? "", env: { PROJECT_MARK: "first" } },
        {
          user: "0190f2d0-0000-7000-8000-0000000000bb",
          cwd: dirs[1] ?? "",
          env: { PROJECT_MARK: "second" },
        },
      ];
      const servers = people.map((person) => tmuxSessionName(person.user, person.cwd));
      try {
        const seen: string[] = [];
        for (const person of people) {
          const opened = await manager.open({
            ...ctx,
            user_id: person.user,
            cols: 80,
            rows: 24,
            cwd: person.cwd,
            user: person.user,
            env: person.env,
          });
          const pair = createStreamPair();
          const out = tap(pair.a);
          manager.attachToken(opened.stream_token, pair.b);
          await out.waitFor("\u001b[?1049h");
          pair.a.send('echo "home=[$HOME] user=[$PERCH_USER] mark=[$PROJECT_MARK]" d""one\r');
          await out.waitFor("] done");
          seen.push(out.output.split("\n").find((line) => line.includes("] done")) ?? "");
          manager.close(opened.pty_id);
        }
        for (const [i, person] of people.entries()) {
          expect(seen[i]).toContain(`home=[${join(homes, person.user)}]`);
          expect(seen[i]).toContain(`user=[${person.user}]`);
          expect(seen[i]).toContain(`mark=[${person.env.PROJECT_MARK}]`);
        }
        // Two servers, one session each, each reattachable by the same -L and -s.
        expect(servers[0]).not.toBe(servers[1]);
        for (const server of servers) {
          const listed = Bun.spawnSync(["tmux", "-L", server, "ls", "-F", "#{session_name}"]);
          expect(listed.stdout.toString().trim()).toBe(server);
        }
      } finally {
        manager.closeAll();
        for (const server of servers) Bun.spawnSync(["tmux", "-L", server, "kill-server"]);
      }
    },
    60_000,
  );
});
