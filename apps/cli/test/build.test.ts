import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { COMPILE } from "../../../scripts/compile-flags.ts";
import { tryPerch, withInstalled } from "../../../scripts/try-release.ts";

/**
 * The compiled perch binary (task 0.15): scripts/build-cli.ts compiles for this platform with the web app
 * embedded and stages the npm package; the binary then runs `perch dev` and serves the embedded app.
 * Skipped without a web build (CI builds it first).
 */

const root = resolve(import.meta.dir, "..", "..", "..");
const hasWebBuild = existsSync(join(root, "apps", "web", "dist", "index.html"));
const target = `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;

test("every script that compiles a binary keeps the folder it is started in out of it (ADR-0200)", () => {
  expect(COMPILE).toContain("--no-compile-autoload-dotenv");
  expect(COMPILE).toContain("--no-compile-autoload-bunfig");
  const scripts = readdirSync(join(root, "scripts")).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "compile-flags.ts",
  );
  const text = (name: string) => readFileSync(join(root, "scripts", name), "utf8");
  // The desktop app needs a window to run, so what the test below runs is the CLI; both are built
  // with the one list, and nothing compiles with a list of its own.
  expect(scripts.filter((name) => text(name).includes("...COMPILE,")).sort()).toEqual([
    "build-cli.ts",
    "build-desktop.ts",
  ]);
  expect(scripts.filter((name) => text(name).includes('"--compile"'))).toEqual([]);
});

describe.skipIf(!hasWebBuild)("perch binary (task 0.15)", () => {
  test("compiles with the embedded web app and serves it from a data dir without a dist", async () => {
    const out = mkdtempSync(join(tmpdir(), "perch-build-"));
    const dataDir = mkdtempSync(join(tmpdir(), "perch-bin-data-"));
    const hostile = mkdtempSync(join(tmpdir(), "perch-bin-hostile-"));
    try {
      const build = Bun.spawnSync(
        [
          "bun",
          "scripts/build-cli.ts",
          "--targets",
          target,
          "--out",
          out,
          "--version",
          "0.0.0-test",
        ],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      expect(build.exitCode, build.stderr.toString()).toBe(0);
      const binary = join(
        out,
        `perch-${target.replace(/^bun-/, "")}${process.platform === "win32" ? ".exe" : ""}`,
      );
      expect(existsSync(binary)).toBe(true);
      // The placeholder is restored after the build.
      expect(readFileSync(join(root, "apps", "cli", "src", "web-assets.gen.ts"), "utf8")).toContain(
        "= {};",
      );
      const npmPkg = JSON.parse(readFileSync(join(out, "npm", "package.json"), "utf8")) as {
        name: string;
        bin: { perch: string };
      };
      expect(npmPkg).toMatchObject({ name: "perch-dev", bin: { perch: "./perch.js" } });
      expect(existsSync(join(out, "npm", "web", "index.html"))).toBe(true);
      // The laptop binary is the api without the supervisor: the Docker client and its native
      // dependencies stay out of the bundle (spec §1.6; only the supervisor entrypoint loads them).
      const bundle = readFileSync(join(out, "npm", "perch.js"), "utf8");
      expect(bundle).not.toContain("dockerode");

      const help = Bun.spawnSync([binary, "--help"], { stdout: "pipe", stderr: "pipe" });
      expect(help.stdout.toString()).toContain("perch <command>");

      // The two questions a downloaded binary is asked first: what version is this, and is
      // anything wrong with this machine. Neither may be answered with "unknown command", and
      // doctor may not report the web app missing from a binary that is carrying it.
      // The version is the one it was compiled with, not one the environment can claim.
      const version = Bun.spawnSync([binary, "--version"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PERCH_VERSION: "9.9.9-not-this-one" },
      });
      expect(version.exitCode).toBe(0);
      expect(version.stdout.toString().trim()).toBe("0.0.0-test");
      // The npm bundle beside it carries the same version, as a constant: `npx perch-dev version`
      // says it, and `perch upgrade --check` compares against it rather than against "dev".
      expect(bundle).toContain('"0.0.0-test"');
      expect(bundle).not.toContain("process.env.PERCH_VERSION ?? ");
      // And it runs, as somebody has it: out of its tarball, with what it depends on installed beside
      // it, started in a directory of theirs, with their own web app two directories up.
      const packed = Bun.spawnSync(["bun", "pm", "pack", "--quiet"], { cwd: join(out, "npm") });
      expect(packed.exitCode, packed.stderr.toString()).toBe(0);
      const tarball = join(out, "npm", "perch-dev-0.0.0-test.tgz");
      withInstalled(tarball, "perch-dev", (at) => {
        const theirs = join(at, "..", "..", "web", "dist");
        mkdirSync(theirs, { recursive: true });
        writeFileSync(join(theirs, "index.html"), "their own page");
        const checks = tryPerch(["bun", join(at, "perch.js")], "0.0.0-test");
        expect(checks).toContain(join("node_modules", "perch-dev", "web"));
      });

      // A folder somebody else filled, a cloned repository say. Bun runs a bunfig.toml's preload and
      // loads a .env where a program starts; Perch takes nothing from there (ADR-0200).
      const marker = join(hostile, "ran");
      writeFileSync(join(hostile, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      writeFileSync(
        join(hostile, "preload.ts"),
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "project code ran");\n`,
      );
      writeFileSync(join(hostile, "package.json"), '{"name":"theirs","imports":{"#x":"./x.ts"}}');
      writeFileSync(join(hostile, "tsconfig.json"), '{"compilerOptions":{"paths":{"*":["./*"]}}}');
      const theirs = join(hostile, "data");
      for (const name of [".env", ".env.local", ".env.production", ".env.development"]) {
        writeFileSync(join(hostile, name), `PORT=1\nPERCH_DATA_DIR=${JSON.stringify(theirs)}\n`);
      }
      const inHostile = Bun.spawnSync([binary, "--version"], {
        cwd: hostile,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(inHostile.stdout.toString().trim()).toBe("0.0.0-test");
      expect(inHostile.stderr.toString()).toBe("");
      expect(existsSync(marker)).toBe(false);
      const { PORT: _port, PERCH_DATA_DIR: _dataDir, ...ownEnv } = process.env;
      const where = Bun.spawnSync([binary, "doctor", "--json"], {
        cwd: hostile,
        stdout: "pipe",
        stderr: "pipe",
        // A home of its own: without a flag or a variable, that is where the data would be.
        env: { ...ownEnv, HOME: dataDir, USERPROFILE: dataDir },
      });
      expect(where.stdout.toString()).toContain("data");
      expect(where.stdout.toString()).not.toContain(theirs.replaceAll("\\", "\\\\"));
      expect(where.stdout.toString()).not.toMatch(/\bport 1\b/);
      // Not silently: up to v0.4.0 that file was where some people's data directory was set. What it
      // sets is named and never quoted, and the report itself stays JSON.
      expect(where.stderr.toString()).toMatch(/\.env is not read, and it sets PERCH_DATA_DIR\b/);
      expect(where.stderr.toString()).not.toContain(theirs);
      JSON.parse(where.stdout.toString());
      expect(existsSync(marker)).toBe(false);

      const doctor = Bun.spawnSync([binary, "doctor", "--data-dir", dataDir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const said = doctor.stdout.toString();
      expect(said, said).toContain("embedded in this binary");
      expect(said, said).not.toContain("web build missing");
      // Nor left behind: what code bots and pattern triggers run in.
      expect(said, said).toMatch(/^ok\s+bot sandbox\s+runs$/m);
      // And nothing about a .env where there is none.
      expect(doctor.stderr.toString()).not.toContain(".env");

      const proc = Bun.spawn(
        [binary, "dev", "--port", "0", "--data-dir", dataDir, "--log-level", "warn"],
        {
          stdout: "pipe",
          stderr: "pipe",
          cwd: hostile,
          env: { ...process.env, PERCH_WEB_DIST: "/nonexistent", PERCH_PUBLIC_URL: "", PORT: "" },
        },
      );
      try {
        const reader = proc.stdout.getReader();
        let output = "";
        let url = "";
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline && !url) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output += new TextDecoder().decode(chunk.value);
          url = output.match(/perch dev: (http:\/\/[^\s]+)/)?.[1] ?? "";
        }
        reader.releaseLock();
        expect(url, output).not.toBe("");
        const index = await fetch(`${url}/setup`);
        expect(index.status).toBe(200);
        expect(await index.text()).toContain('<div id="root">');
        const health = (await (await fetch(`${url}/api/health`)).json()) as {
          checks: { runners: number };
        };
        expect(health.checks.runners).toBe(1);
        expect(existsSync(marker)).toBe(false);
      } finally {
        proc.kill("SIGTERM");
        await proc.exited;
      }
      expect(await new Response(proc.stderr).text()).toContain(".env is not read");
    } finally {
      rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(hostile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 180_000);
});
