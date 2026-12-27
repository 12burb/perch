import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../../../packages/db/src/index.ts";
import { lockDataDir, lockFile } from "../../cli/src/data-lock.ts";
import { laptopLayout } from "../../cli/src/paths.ts";
import type { WindowRequest } from "../src/desktop.ts";
import { messageCommand, showFailure } from "../src/failure.ts";
import { childLaptopStarter, serveArgs } from "../src/laptop-child.ts";
import { loginShellPath, terminalPath } from "../src/shell-path.ts";
import { fileSink, LOG_FILE, ROTATE_AT, stdStreamsAttached, streamSink } from "../src/sink.ts";

const dir = mkdtempSync(join(tmpdir(), "perch-desktop-child-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A stand-in for `perch-desktop --serve`: logs a line, prints the ready line, waits for stdin to close.
const FAKE_SERVER = `
const args = process.argv.slice(2);
console.log(JSON.stringify({ level: 30, msg: "booting", args }));
console.error("from stderr");
console.log(JSON.stringify({ serve: "ready", url: "http://localhost:47160", dataDir: "/data" }));
process.stdin.on("end", () => { console.log("released"); process.exit(0); });
process.stdin.resume();
`;

describe("the server child process", () => {
  test("--serve arguments carry the port, the public URL, the log level, and the data dir", () => {
    expect(
      serveArgs({
        port: 47160,
        publicUrl: "http://localhost:47160",
        logLevel: "warn",
        dataDir: "/d",
      }),
    ).toEqual([
      "--serve",
      "--port",
      "47160",
      "--public-url",
      "http://localhost:47160",
      "--log-level",
      "warn",
      "--data-dir",
      "/d",
    ]);
    expect(serveArgs({ port: 0, publicUrl: "http://localhost:0", logLevel: "info" })).not.toContain(
      "--data-dir",
    );
  });

  test("resolves on the ready line, forwards every line of both streams, stops when told", async () => {
    const script = join(dir, "server.ts");
    writeFileSync(script, FAKE_SERVER);
    const forwarded: string[] = [];
    const start = childLaptopStarter((stream, line) => forwarded.push(`${stream}: ${line}`), {
      command: () => [process.execPath, script],
    });
    const laptop = await start({
      port: 47160,
      publicUrl: "http://localhost:47160",
      logLevel: "warn",
    });
    expect(laptop.url).toBe("http://localhost:47160");
    expect(laptop.dataDir).toBe("/data");
    await laptop.stop();
    await laptop.stop(); // idempotent
    expect(forwarded.some((line) => line.includes('"msg":"booting"'))).toBe(true);
    expect(forwarded.some((line) => line.includes('"--port","47160"'))).toBe(true);
    expect(forwarded).toContain("err: from stderr");
    expect(forwarded).toContain("out: released");
  });

  test("a child that exits before the ready line rejects with its exit code", async () => {
    const script = join(dir, "dies.ts");
    writeFileSync(script, "console.log('no server today'); process.exit(3);");
    const start = childLaptopStarter(() => {}, { command: () => [process.execPath, script] });
    await expect(
      start({ port: 47160, publicUrl: "http://localhost:47160", logLevel: "warn" }),
    ).rejects.toThrow("exited with 3 before it was ready");
  });

  test("one that dies without a reason is told by what it said last", async () => {
    const script = join(dir, "crashes.ts");
    writeFileSync(script, "console.error('the disk is on fire'); process.exit(4);");
    const start = childLaptopStarter(() => {}, { command: () => [process.execPath, script] });
    await expect(
      start({ port: 1, publicUrl: "http://localhost:1", logLevel: "warn" }),
    ).rejects.toThrow("exited with 4 before it was ready:\nthe disk is on fire");
  });

  test("it stops when the app has gone, however it went", async () => {
    const server = join(dir, "outlives.ts");
    const stopped = join(dir, "stopped");
    const alive = join(dir, "server.pid");
    writeFileSync(
      server,
      `await Bun.write(${JSON.stringify(alive)}, String(process.pid));
      console.log(JSON.stringify({ serve: "ready", url: "http://localhost:1", dataDir: "/d" }));
      process.stdin.on("end", async () => { await Bun.write(${JSON.stringify(stopped)}, "yes"); process.exit(0); });
      process.stdin.resume();`,
    );
    const app = join(dir, "app.ts");
    writeFileSync(
      app,
      `import { childLaptopStarter } from ${JSON.stringify(join(import.meta.dir, "..", "src", "laptop-child.ts"))};
      await childLaptopStarter(() => {}, { command: () => [process.execPath, ${JSON.stringify(server)}] })(
        { port: 1, publicUrl: "http://localhost:1", logLevel: "warn" });
      console.log("open");`,
    );
    const proc = Bun.spawn([process.execPath, app], { stdout: "pipe", stderr: "inherit" });
    const reader = proc.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("open");
    const pid = Number(readFileSync(alive, "utf8"));
    const there = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    expect(there()).toBe(true);
    proc.kill("SIGKILL");
    await proc.exited;
    for (let i = 0; i < 200 && there(); i += 1) await Bun.sleep(25);
    expect(there()).toBe(false);
    // It hears that nobody is there any more and stops in order. Windows ends the children of a
    // process that is killed together with it, and leaves nobody to hear anything.
    if (process.platform !== "win32") expect(existsSync(stopped)).toBe(true);
  }, 30_000);
});

describe("perch-desktop --serve itself", () => {
  const entry = join(import.meta.dir, "..", "src", "index.ts");
  const command = () => [process.execPath, entry];
  const at = { port: 0, publicUrl: "http://localhost:0", logLevel: "info" };

  test("its reason not to start reaches the app in its own words", async () => {
    const dataDir = join(dir, "held");
    const lock = lockDataDir(dataDir, "perch dev");
    try {
      await expect(childLaptopStarter(() => {}, { command })({ ...at, dataDir })).rejects.toThrow(
        new RegExp(
          `^${RegExp.escape(dataDir)} is in use by another Perch \\(perch dev, pid ${process.pid}`,
        ),
      );
    } finally {
      lock.release();
    }
  }, 60_000);

  test("a query that fails while it starts is told without the values it was given (ADR-0224)", async () => {
    const dataDir = join(dir, "broken");
    mkdirSync(dataDir, { recursive: true });
    const handle = await createDb({ url: laptopLayout(dataDir).databaseUrl });
    await handle.migrate();
    await handle.db.execute('drop table "projects" cascade');
    await handle.close();
    const why = await childLaptopStarter(() => {}, { command })({ ...at, dataDir }).then(
      () => "it started",
      (error: Error) => error.message,
    );
    expect(why).toStartWith('relation "projects" does not exist (update "projects" set');
    expect(why).not.toContain("params:");
  }, 60_000);

  test("the log file is written while the app's own thread is the window's", async () => {
    const dataDir = join(dir, "logging");
    const sink = fileSink(dataDir);
    const start = childLaptopStarter((stream, line) => sink[stream](line), {
      command,
      logToFile: true,
    });
    const laptop = await start({ ...at, dataDir });
    try {
      // Somebody uses it, while this thread does nothing else: a window's run loop has it.
      Bun.spawn([process.execPath, "-e", `await fetch("${laptop.url}/api/health")`]);
      const until = Date.now() + 20_000;
      const log = () => readFileSync(join(dataDir, LOG_FILE), "utf8");
      while (!log().includes('"msg":"request"') && Date.now() < until) Bun.sleepSync(50);
      expect(log()).toMatch(/^\d{4}-\d{2}-\d{2}T\S+ out \{.*"msg":"request"\}$/m);
    } finally {
      await laptop.stop();
    }
    expect(existsSync(lockFile(dataDir))).toBe(false);
  }, 90_000);

  test.skipIf(process.platform === "win32")(
    "a signal stops it as the window closing does",
    async () => {
      const dataDir = join(dir, "signalled");
      const proc = Bun.spawn([...command(), ...serveArgs({ ...at, dataDir })], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      // From before it is up, as a logout can come.
      while (!existsSync(lockFile(dataDir))) await Bun.sleep(5);
      proc.kill("SIGHUP");
      expect(await proc.exited).toBe(0);
      expect(existsSync(lockFile(dataDir))).toBe(false);
    },
    60_000,
  );
});

// Windows has one PATH, whatever a program is started from.
describe.skipIf(process.platform === "win32")("an app that was opened with a click", () => {
  /** A stand-in for a login shell: a noisy profile, then the command as a real shell would run it. */
  function shell(name: string, profile: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${profile}\neval "$2"\n`);
    chmodSync(path, 0o755);
    return path;
  }

  test("finds what the person's own shell finds, in the server and what it starts", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gemini"), "#!/bin/sh\n");
    chmodSync(join(bin, "gemini"), 0o755);
    const zsh = shell("zsh", `echo "Welcome back"; export PATH="${bin}:$PATH"`);
    const before = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    let path = "";
    try {
      expect(Bun.which("gemini", { PATH: process.env.PATH })).toBeNull();
      path = await terminalPath({ shell: zsh });
    } finally {
      process.env.PATH = before;
    }
    expect(path).toStartWith(`${bin}:/usr/bin:/bin`);
    expect(new Set(path.split(":")).size).toBe(path.split(":").length);
    const script = join(dir, "looks.ts");
    writeFileSync(script, 'console.error("found " + Bun.which("gemini")); process.exit(1);');
    const start = childLaptopStarter(() => {}, {
      command: () => [process.execPath, script],
      env: async () => ({ ...process.env, PATH: path }),
    });
    await expect(start(at())).rejects.toThrow(`found ${join(bin, "gemini")}`);
  });

  const at = () => ({ port: 1, publicUrl: "http://localhost:1", logLevel: "warn" });

  test("asks a shell that has no terminal and no process group of ours to stop", async () => {
    // An interactive shell in the background of a terminal stops its group, and the app with it.
    const alone = shell("alone", 'PATH="/$$/$(ps -o pgid= -p $$ | tr -d " "):$PATH"');
    const [, pid, group] = ((await loginShellPath({ shell: alone })) ?? "").split(/[/:]/);
    expect(pid).toMatch(/^\d+$/);
    expect(group).toBe(pid ?? "?");
  });

  test("does not wait for a profile that never ends, nor need a shell at all", async () => {
    const started = performance.now();
    const stuck = shell("stuck", "sleep 60 & sleep 60");
    expect(await loginShellPath({ shell: stuck, timeoutMs: 200 })).toBeNull();
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(await loginShellPath({ shell: join(dir, "no-such-shell") })).toBeNull();
    // What there was stays.
    expect(await terminalPath({ shell: join(dir, "no-such-shell") })).toStartWith(
      (process.env.PATH ?? "").split(":")[0] ?? "?",
    );
  }, 30_000);
});

describe("a failure somebody has to be shown", () => {
  test("is a page of its own words, in a window that keeps nothing in the data directory", async () => {
    const windows: WindowRequest[] = [];
    await showFailure('<b> & "why"', async (window) => {
      windows.push(window);
      return { loaded: null, pageEvents: true };
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.html).toContain("Perch did not start");
    expect(windows[0]?.html).toContain('<p>&#60;b&#62; &#38; "why"</p>');
    expect(windows[0]?.dataDir).toStartWith(tmpdir());
    expect(existsSync(windows[0]?.dataDir ?? tmpdir())).toBe(false);
  });

  test("is the platform's own message where there is no window to be had", async () => {
    const shown: string[] = [];
    const noWebview = async () => {
      throw new Error("libwebkit2gtk-4.1.so.0: cannot open shared object file");
    };
    await showFailure("no webview", noWebview, async (text) => void shown.push(text));
    expect(shown).toEqual(["no webview"]);
    const only = (name: string) => (one: string) => (one === name ? `/usr/bin/${name}` : null);
    expect(messageCommand("why", only("zenity"))).toContain("--text=why");
    expect(messageCommand("why", only("kdialog"))?.at(-1)).toBe("why");
    expect(messageCommand("why", () => null)).toBeNull();
  });
});

describe("the sink", () => {
  test("a file sink writes timestamped lines under <dataDir>/desktop and rotates once past the limit", () => {
    const dataDir = join(dir, "data");
    const sink = fileSink(dataDir);
    expect(sink.file).toBe(join(dataDir, LOG_FILE));
    sink.out('{"smoke":"ok"}');
    sink.err("perch-desktop: something");
    const text = readFileSync(join(dataDir, LOG_FILE), "utf8");
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T[^ ]+ out \{"smoke":"ok"\}\n/);
    expect(text).toContain(" err perch-desktop: something\n");

    writeFileSync(join(dataDir, LOG_FILE), "x".repeat(ROTATE_AT + 1));
    const rotated = fileSink(dataDir);
    rotated.out("fresh");
    expect(statSync(`${join(dataDir, LOG_FILE)}.1`).size).toBe(ROTATE_AT + 1);
    expect(readFileSync(join(dataDir, LOG_FILE), "utf8")).toContain(" out fresh\n");
  });

  test("the stream sink has no file; outside Windows the streams always count as attached", async () => {
    expect(streamSink().file).toBeNull();
    if (process.platform !== "win32") expect(await stdStreamsAttached()).toBe(true);
    else expect(typeof (await stdStreamsAttached())).toBe("boolean");
  });
});
