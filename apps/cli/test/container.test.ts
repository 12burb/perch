import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STACKS } from "@perch/templates";
import { containerArgv, dataDirProblem } from "../src/container.ts";
import { lockDataDir, lockFile } from "../src/data-lock.ts";
import { CONTAINER_PORT, CONTAINER_PREVIEW_PORT } from "../src/paths.ts";

/**
 * The one-container image's entrypoint (ADR-0195): what follows the image's name becomes a perch
 * command, and the process it starts is `perch dev` itself. The image around it is proved by the
 * `one-container` job in .github/workflows/ci.yml, which builds and runs it.
 */

const entrypoint = resolve(import.meta.dir, "..", "src", "container.ts");
let dataDir = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "perch-container-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("what follows the image's name", () => {
  const serving = ["--host", "0.0.0.0", "--port", "7372", "--preview-port", "7373"];

  test("nothing is perch dev, on every address the container has", () => {
    expect(containerArgv([], {})).toEqual(["dev", ...serving]);
  });

  test("PERCH_PUBLIC_URL reaches perch dev as the flag it reads", () => {
    expect(containerArgv([], { PERCH_PUBLIC_URL: "http://localhost:8080" })).toEqual([
      "dev",
      ...serving,
      "--public-url",
      "http://localhost:8080",
    ]);
  });

  test("previews have the image's other port, or the one PERCH_PREVIEW_PORT names (ADR-0197)", () => {
    const at = (env: Record<string, string>) => {
      const argv = containerArgv([], env);
      return argv[argv.indexOf("--preview-port") + 1];
    };
    expect(at({})).toBe("7373");
    expect(at({ PERCH_PREVIEW_PORT: "" })).toBe("7373");
    expect(at({ PERCH_PREVIEW_PORT: "8001" })).toBe("8001");
  });

  test("flags are perch dev's and come last, so they win over the image's own", () => {
    const argv = ["dev", ...serving, "--log-level", "debug"];
    expect(containerArgv(["--log-level", "debug"], {})).toEqual(argv);
    expect(containerArgv(["dev", "--log-level", "debug"], {})).toEqual(argv);
  });

  test("the demo is served the same way", () => {
    expect(containerArgv(["demo", "--no-project"], { PERCH_PUBLIC_URL: "http://x" })).toEqual([
      "demo",
      ...serving,
      "--public-url",
      "http://x",
      "--no-project",
    ]);
  });

  test("any other command, and the version, run as they were given", () => {
    for (const argv of [["backup", "/data/backups/monday"], ["doctor"], ["--version"], ["-v"]]) {
      expect(containerArgv(argv, { PERCH_PUBLIC_URL: "http://x" })).toEqual(argv);
    }
  });

  test("Perch is not on a port a starter project's dev server wants", () => {
    expect(STACKS.map((stack) => stack.port)).not.toContain(CONTAINER_PORT);
    expect(STACKS.map((stack) => stack.port)).not.toContain(CONTAINER_PREVIEW_PORT);
  });
});

describe("the data volume", () => {
  test("one this user can write is fine, made if it is not there", () => {
    expect(dataDirProblem(join(dataDir, "new"))).toBeNull();
    expect(existsSync(join(dataDir, "new"))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("one of its own is nobody else's to read", () => {
    // What `mkdir` and the chown the docs give leave behind: the database, open to the whole machine.
    chmodSync(dataDir, 0o755);
    expect(dataDirProblem(dataDir)).toBeNull();
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  // Root can write anywhere, and Windows has no mode bits to take away.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "one it cannot write is answered with what to do",
    () => {
      chmodSync(dataDir, 0o500);
      const problem = dataDirProblem(dataDir);
      chmodSync(dataDir, 0o700);
      expect(problem).toContain(`chown -R ${process.getuid?.()}:${process.getgid?.()}`);
    },
  );
});

// Windows ends a process on a signal instead of telling it, and never runs this image.
describe.skipIf(process.platform === "win32")("the container's process", () => {
  function start(args: string[] = []) {
    return Bun.spawn(["bun", entrypoint, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PERCH_DATA_DIR: dataDir, PERCH_PUBLIC_URL: "", PORT: "" },
    });
  }

  test("a stop while the first boot is still making the database lets it finish, then exits 0", async () => {
    const proc = start(["--port", "0", "--preview-port", "0", "--log-level", "silent"]);
    // The directory is taken before the database is made in it.
    const deadline = Date.now() + 30_000;
    while (!existsSync(lockFile(dataDir)) && Date.now() < deadline) await Bun.sleep(5);
    proc.kill("SIGTERM");
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(output).toContain("perch dev: http://");
    expect(existsSync(lockFile(dataDir))).toBe(false);
    expect(existsSync(join(dataDir, "data", "PG_VERSION"))).toBe(true);
  }, 90_000);

  test("a directory another Perch holds is refused in one line, with an exit code of its own", async () => {
    const lock = lockDataDir(dataDir, "perch dev");
    try {
      const proc = start();
      const said = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(75);
      expect(said.trim().split("\n")).toHaveLength(1);
      expect(said).toStartWith(`perch: ${dataDir} is in use by another Perch (perch dev, pid `);
    } finally {
      lock.release();
    }
  }, 30_000);
});
