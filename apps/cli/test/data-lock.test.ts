import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { DataDirInUse, describeHolder, lockDataDir, lockFile } from "../src/data-lock.ts";

/**
 * One Perch per data directory (ADR-0175). PGlite lets a second process open the same files, and
 * whichever closes last overwrites what the other committed; the lock is what stops the second.
 */

let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "perch-lock-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** A pid that was running a moment ago and is not now. */
async function goneProcessId(): Promise<number> {
  const proc = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  return proc.pid;
}

describe("the data directory lock", () => {
  test("a second holder is refused with who holds it, and a release lets the next one in", () => {
    const first = lockDataDir(dataDir, "perch dev");
    expect(existsSync(lockFile(dataDir))).toBe(true);
    first.describe({ url: "http://127.0.0.1:3000" });
    let refused: unknown = null;
    try {
      lockDataDir(dataDir, "perch backup");
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(DataDirInUse);
    const holder = (refused as DataDirInUse).holder;
    expect(holder.pid).toBe(process.pid);
    expect(holder.command).toBe("perch dev");
    expect(holder.url).toBe("http://127.0.0.1:3000");
    expect((refused as Error).message).toContain(`pid ${process.pid}`);
    first.release();
    expect(existsSync(lockFile(dataDir))).toBe(false);
    const second = lockDataDir(dataDir, "perch backup");
    second.release();
    // Releasing twice is harmless.
    second.release();
  });

  test("a lock left by a process that is gone is taken over", async () => {
    const pid = await goneProcessId();
    writeFileSync(
      lockFile(dataDir),
      JSON.stringify({ pid, startedAt: new Date().toISOString(), command: "perch dev" }),
    );
    const lock = lockDataDir(dataDir, "perch doctor");
    const written = JSON.parse(readFileSync(lockFile(dataDir), "utf8")) as { pid: number };
    expect(written.pid).toBe(process.pid);
    lock.release();
  });

  test("a lock with this pid that this process never took is a leftover, not a holder", () => {
    // In a container every start can be pid 1: the lock a crashed start left has the same pid.
    writeFileSync(
      lockFile(dataDir),
      JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z", command: "x" }),
    );
    const lock = lockDataDir(dataDir, "perch dev");
    lock.release();
  });

  test("the refusal names the machine or container the holder runs in, when it is another one", () => {
    const holder = { pid: 7, startedAt: "", command: "perch dev", url: "http://localhost:3000" };
    expect(describeHolder({ ...holder, host: "other" })).toBe(
      "perch dev, pid 7 on other, at http://localhost:3000",
    );
    expect(describeHolder({ ...holder, host: hostname() })).toBe(
      "perch dev, pid 7, at http://localhost:3000",
    );
  });

  test("an unreadable lock file is treated as a leftover", () => {
    writeFileSync(lockFile(dataDir), "not json");
    const lock = lockDataDir(dataDir, "perch dev");
    lock.release();
  });
});

describe("the data directory itself", () => {
  test.skipIf(process.platform === "win32")("is nobody else's to enter, new or not", () => {
    const fresh = join(dataDir, "fresh");
    lockDataDir(fresh, "perch dev").release();
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    chmodSync(dataDir, 0o755);
    lockDataDir(dataDir, "perch dev").release();
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });
});

/**
 * macOS, Windows and musl have no kernel lock to ask, so there the lock file decides alone. Processes
 * told that they are on macOS take that path on every machine the tests run on.
 */
describe("where the lock file decides", () => {
  const module = JSON.stringify(join(import.meta.dir, "..", "src", "data-lock.ts"));

  /** Starts a process that takes the directory at the given moment, and says how that went. */
  function taker(at = 0) {
    const source = `
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(process.platform === "win32" ? "win32" : "darwin")} });
      const { lockDataDir } = await import(${module});
      while (Date.now() < ${at}) {}
      try {
        lockDataDir(${JSON.stringify(dataDir)}, "perch dev");
        console.log("holds");
        await Bun.stdin.text();
      } catch (error) {
        console.log(error.message);
      }
    `;
    return Bun.spawn([process.execPath, "-e", source], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
  }

  async function said(proc: ReturnType<typeof taker>): Promise<string> {
    const reader = proc.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    return new TextDecoder().decode(value).trim();
  }

  function leftover(startedAt: number, pid = process.pid): void {
    writeFileSync(
      lockFile(dataDir),
      JSON.stringify({ pid, startedAt: new Date(startedAt).toISOString(), command: "perch dev" }),
    );
  }

  test("a lock from before the machine started is a leftover, whoever has its pid now", async () => {
    leftover(Date.now() - uptime() * 1000 - 3_600_000);
    const proc = taker();
    expect(await said(proc)).toBe("holds");
    proc.stdin.end();
    await proc.exited;
  }, 30_000);

  test("a live pid is believed, and the refusal names the file that says so", async () => {
    leftover(Date.now());
    const proc = taker();
    const refusal = await said(proc);
    await proc.exited;
    expect(refusal).toContain(`pid ${process.pid}`);
    expect(refusal).toContain(`if it is not running any more, remove ${lockFile(dataDir)}`);
  }, 30_000);

  test("of several started at one instant after a crash, one holds the directory", async () => {
    const gone = await goneProcessId();
    for (let round = 0; round < 20; round += 1) {
      leftover(Date.now(), gone);
      const at = Date.now() + 400;
      const all = [taker(at), taker(at), taker(at)];
      const answers = await Promise.all(all.map(said));
      for (const proc of all) proc.stdin.end();
      await Promise.all(all.map((proc) => proc.exited));
      expect(answers.filter((one) => one === "holds")).toHaveLength(1);
      expect(answers.filter((one) => one.includes("is in use by another Perch"))).toHaveLength(2);
    }
    // And nothing it needed on the way is left behind.
    expect(readdirSync(dataDir)).toEqual([]);
  }, 120_000);
});

/**
 * Two containers on one volume see each other's lock file and not each other's processes, so a pid
 * says nothing there (ADR-0195). The kernel's lock does: it is held by the open file, whichever pid
 * namespace that file was opened in, and it goes when the holder does.
 */
describe.skipIf(process.platform !== "linux")("the kernel's lock behind it", () => {
  const running: Array<ReturnType<typeof Bun.spawn>> = [];

  afterEach(async () => {
    for (const proc of running.splice(0)) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  });

  /** Another Perch, holding the directory until it is killed (or, with `then`, until that ends). */
  async function holder(then = "await Bun.sleep(60_000);") {
    const source = `
      import { lockDataDir } from ${JSON.stringify(join(import.meta.dir, "..", "src", "data-lock.ts"))};
      lockDataDir(${JSON.stringify(dataDir)}, "perch dev");
      console.log("locked");
      ${then}
    `;
    const proc = Bun.spawn([process.execPath, "-e", source], { stdout: "pipe", stderr: "inherit" });
    running.push(proc);
    const reader = proc.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(value)).toContain("locked");
    return proc;
  }

  /** What the lock file says when its holder is in another container: a pid that means nothing here. */
  function asIfFromAnotherContainer(pid: number): void {
    const written = JSON.parse(readFileSync(lockFile(dataDir), "utf8")) as Record<string, unknown>;
    writeFileSync(lockFile(dataDir), JSON.stringify({ ...written, pid, host: "elsewhere" }));
  }

  test("a holder in another container is refused, whatever pid its lock file names", async () => {
    await holder();
    // The two shapes a pid takes there: one that is not running here, and this process's own.
    for (const pid of [await goneProcessId(), process.pid]) {
      asIfFromAnotherContainer(pid);
      // Known, not guessed: nothing is said about removing a file.
      expect(() => lockDataDir(dataDir, "perch backup")).toThrow(
        /perch dev, pid \d+ on elsewhere\); stop it first, or pass --data-dir$/,
      );
    }
  });

  test("a holder that was killed leaves the directory free, even when its pid is in use here", async () => {
    const proc = await holder();
    // The next container can give the pid the dead one had to something else that is running.
    asIfFromAnotherContainer(process.ppid);
    proc.kill("SIGKILL");
    await proc.exited;
    lockDataDir(dataDir, "perch dev").release();
  });

  test("a child the holder started does not keep the lock", async () => {
    const proc = await holder(`
      const child = Bun.spawn(["sleep", "10"], { stdio: ["ignore", "ignore", "ignore"] });
      child.unref();
      console.log("child " + child.pid);
      process.exit(0);
    `);
    await proc.exited;
    lockDataDir(dataDir, "perch dev").release();
  });

  test("in the image, a Perch outside it that could not ask the kernel is believed", async () => {
    // macOS and Windows have no such lock, and a release from before it never took one: what the
    // container sees is a file, and a pid of the machine around it that is nobody's in here.
    process.env.PERCH_CONTAINER_IMAGE = "ghcr.io/12burb/perch";
    try {
      const pid = await goneProcessId();
      for (const host of [{}, { host: "a-laptop" }]) {
        writeFileSync(
          lockFile(dataDir),
          JSON.stringify({ pid, startedAt: "", command: "perch dev", ...host }),
        );
        expect(() => lockDataDir(dataDir, "perch dev")).toThrow(
          `if it is not running any more, remove ${lockFile(dataDir)}`,
        );
      }
      // Its own leftover, on a volume that does no locks, is still one.
      writeFileSync(
        lockFile(dataDir),
        JSON.stringify({ pid, startedAt: "", command: "perch dev", host: hostname() }),
      );
      lockDataDir(dataDir, "perch dev").release();
    } finally {
      delete process.env.PERCH_CONTAINER_IMAGE;
    }
  });

  test("a Perch from before the kernel lock, running here, still holds the directory", () => {
    writeFileSync(
      lockFile(dataDir),
      JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString(), command: "old" }),
    );
    expect(() => lockDataDir(dataDir, "perch dev")).toThrow(DataDirInUse);
    // The refused attempt let go of the kernel's lock.
    rmSync(lockFile(dataDir));
    lockDataDir(dataDir, "perch dev").release();
  });
});
