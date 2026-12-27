import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../src/exec.ts";
import { PolicyDenied, runnerPolicy } from "../src/policy.ts";
import { projectDir } from "../src/projects.ts";

/** Task 1.5: exec runs one policy-checked shell command with a budget and capped output. */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000dd";
const ctx = { workspace_id: WS, user_id: USER, cap: "test" } as const;
const win = process.platform === "win32";

let root = "";
let dir = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "perch-exec-"));
  dir = projectDir(root, WS, PROJECT);
  mkdirSync(dir, { recursive: true });
});
// Windows releases a directory a killed child was using a moment later: retry the cleanup.
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

describe("exec (task 1.5)", () => {
  test("runs in the project, reports exit code, output, and timing", async () => {
    const opts = { root, policy: runnerPolicy() };
    const ok = await exec(opts, { ...ctx, command: "echo hi", cwd: dir, timeout: 10_000 });
    expect(ok.stdout.trim()).toBe("hi");
    expect(ok).toMatchObject({ exitCode: 0, stderr: "", timedOut: false });
    expect(ok.durationMs).toBeGreaterThanOrEqual(0);

    const failed = await exec(opts, {
      ...ctx,
      command: win ? "echo oops 1>&2 & exit 3" : "echo oops >&2; exit 3",
      cwd: dir,
      timeout: 10_000,
    });
    expect(failed.exitCode).toBe(3);
    expect(failed.stderr.trim()).toBe("oops");

    // cwd is relative to the projects root when not absolute.
    const relative = await exec(opts, {
      ...ctx,
      command: "echo rel",
      cwd: `${WS}/${PROJECT}`,
      timeout: 10_000,
    });
    expect(relative.stdout.trim()).toBe("rel");
  });

  test("a command that has a name can be ended by it, with everything it started", async () => {
    const running = new Map<string, () => void>();
    const id = crypto.randomUUID();
    const command = win ? "ping -n 60 127.0.0.1 >NUL" : "sleep 60 & sleep 60";
    const run = exec(
      { root, policy: runnerPolicy(), running },
      { ...ctx, id, command, cwd: dir, timeout: 60_000 },
    );
    while (!running.has(id)) await Bun.sleep(10);
    running.get(id)?.();
    const ended = await run;
    expect(ended.timedOut).toBe(false);
    expect(ended.exitCode).not.toBe(0);
    expect(ended.durationMs).toBeLessThan(30_000);
    expect(running.size).toBe(0);
  });

  test("the runner's own secrets never reach a command (AGENTS.md §1.6)", async () => {
    const before = process.env.PERCH_RUNNER_TOKEN;
    process.env.PERCH_RUNNER_TOKEN = "prt_leaked";
    try {
      const result = await exec(
        { root, policy: runnerPolicy() },
        {
          ...ctx,
          command: win ? "echo tok=[%PERCH_RUNNER_TOKEN%]" : "echo tok=[$PERCH_RUNNER_TOKEN]",
          cwd: dir,
          timeout: 10_000,
        },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("tok=[");
      expect(result.stdout).not.toContain("prt_leaked");
      // Blanked, not dropped (ADR-0160): a POSIX shell expands it to nothing.
      if (!win) expect(result.stdout.trim()).toBe("tok=[]");
    } finally {
      if (before === undefined) delete process.env.PERCH_RUNNER_TOKEN;
      else process.env.PERCH_RUNNER_TOKEN = before;
    }
  });

  test("a project instead of a cwd runs in that project's directory (task 3.18)", async () => {
    const opts = { root, policy: runnerPolicy() };
    // The testing loop names the project rather than the directory: where a project lives is the
    // runner's business, and an api that has to know is an api that has to agree with it.
    const named = await exec(opts, {
      ...ctx,
      command: win ? "cd" : "pwd",
      project: PROJECT,
      timeout: 10_000,
    });
    expect(named.exitCode).toBe(0);
    expect(named.stdout.trim().replace(/\\/g, "/")).toContain(`${WS}/${PROJECT}`);

    // A cwd still wins when both are given: it is the more specific of the two.
    mkdirSync(join(dir, "inner"), { recursive: true });
    const both = await exec(opts, {
      ...ctx,
      command: win ? "cd" : "pwd",
      cwd: join(dir, "inner"),
      project: PROJECT,
      timeout: 10_000,
    });
    expect(both.stdout.trim().replace(/\\/g, "/")).toContain("/inner");
  });

  test("a command over its budget is killed and reported", async () => {
    const opts = { root, policy: runnerPolicy() };
    const slow = await exec(opts, {
      ...ctx,
      command: win ? "ping -n 10 127.0.0.1 > NUL" : "sleep 5.31",
      cwd: dir,
      timeout: 200,
    });
    expect(slow.timedOut).toBe(true);
    expect(slow.exitCode).toBeNull();
    expect(slow.durationMs).toBeLessThan(5_000);
    // The whole tree is gone: nothing keeps the project directory busy (Windows) or runs on.
    if (process.platform !== "win32") {
      await Bun.sleep(100);
      // Only a real `sleep 5.31` process counts (not shells whose command line quotes it).
      const lingering = Bun.spawnSync([
        "sh",
        "-c",
        "ps -eo comm=,args= | grep '^sleep ' | grep '5.31' || true",
      ])
        .stdout.toString()
        .trim();
      expect(lingering).toBe("");
    }
  });

  test("the policy hook refuses denied commands and directories outside the projects root", async () => {
    const opts = { root, policy: runnerPolicy() };
    await expect(
      exec(opts, { ...ctx, command: "rm -rf /", cwd: dir, timeout: 1_000 }),
    ).rejects.toThrow(PolicyDenied);
    await expect(
      exec(opts, { ...ctx, command: "echo hi", cwd: tmpdir(), timeout: 1_000 }),
    ).rejects.toThrow(PolicyDenied);
    const anywhere = { root, policy: runnerPolicy({ execAnywhere: true }) };
    const out = await exec(anywhere, {
      ...ctx,
      command: "echo hi",
      cwd: tmpdir(),
      timeout: 10_000,
    });
    expect(out.stdout.trim()).toBe("hi");
    await expect(
      exec(opts, { ...ctx, command: "echo hi", cwd: join(dir, "missing"), timeout: 1_000 }),
    ).rejects.toThrow(/cwd does not exist/);
  });

  test("output is capped", async () => {
    const opts = { root, policy: runnerPolicy(), maxOutputBytes: 100 };
    const big = await exec(opts, {
      ...ctx,
      command: win ? "for /L %i in (1,1,50) do @echo 0123456789" : "yes 0123456789 | head -n 50",
      cwd: dir,
      timeout: 10_000,
    });
    expect(big.stdout.length).toBeLessThan(140);
    expect(big.stdout).toContain("[truncated]");
  });

  test.skipIf(win)(
    "what a command writes arrives whole, and its pipes are closed after",
    async () => {
      const opts = { root, policy: runnerPolicy() };
      // Three-byte characters over many pieces, with pauses in between, on both outputs.
      const command =
        'for i in 1 2 3; do for j in $(seq 1 3000); do printf "%s" "€€€€€€€€€€"; done; sleep 0.05; done; printf "ün" >&2; exit 3';
      const open = () => (process.platform === "linux" ? readdirSync("/proc/self/fd").length : 0);
      await exec(opts, { ...ctx, command: "true", cwd: dir, timeout: 10_000 });
      const before = open();
      for (let i = 0; i < 3; i++) {
        const said = await exec(opts, { ...ctx, command, cwd: dir, timeout: 20_000 });
        expect(said.exitCode).toBe(3);
        expect(said.stdout === "€".repeat(90_000)).toBe(true);
        expect(said.stderr).toBe("ün");
      }
      // A child that outlives its shell and keeps the pipe is left behind when the time is up.
      const left = await exec(opts, {
        ...ctx,
        command: "echo started; sleep 30 & wait",
        cwd: dir,
        timeout: 300,
      });
      expect(left).toMatchObject({ timedOut: true, stdout: "started\n" });
      expect(left.durationMs).toBeLessThan(3_000);
      expect(open()).toBeLessThanOrEqual(before);
    },
    30_000,
  );

  test.skipIf(win)(
    "a command that never stops writing does not hold up everything else",
    async () => {
      // A read that finds bytes waiting settles without the event loop turning, so a loop over them
      // could go on for seconds: no timer fired, the command's own time limit included.
      const line = "0123456789".repeat(4);
      let last = performance.now();
      let longest = 0;
      const tick = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 10);
      const flood = await exec(
        { root, policy: runnerPolicy(), maxOutputBytes: 1024 },
        { ...ctx, command: `yes ${line} & yes ${line} & wait`, cwd: dir, timeout: 1_500 },
      );
      clearInterval(tick);
      longest = Math.max(longest, performance.now() - last);
      expect(flood.timedOut).toBe(true);
      expect(longest).toBeLessThan(500);
      expect(flood.durationMs).toBeLessThan(2_500);
    },
    20_000,
  );

  test.skipIf(win)(
    "a command that never stops writing does not fill the runner's memory",
    async () => {
      const before = process.memoryUsage().rss;
      let peak = before;
      const watch = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 20);
      const flood = await exec(
        { root, policy: runnerPolicy(), maxOutputBytes: 1024 },
        {
          ...ctx,
          command: "yes 0123456789012345678901234567890123456789",
          cwd: dir,
          timeout: 1_500,
        },
      );
      clearInterval(watch);
      expect(flood.timedOut).toBe(true);
      expect(flood.stdout).toEndWith("… [truncated]");
      expect(flood.stdout.length).toBeLessThan(1_100);
      // It held over a gigabyte a second; what is left is the pipe's own chunks passing through.
      expect(peak - before).toBeLessThan(400 * 1_048_576);
    },
    20_000,
  );
});
