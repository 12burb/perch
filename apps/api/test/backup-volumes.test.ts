import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "../src/logging.ts";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  type BackupManifest,
  readManifest,
} from "../src/services/backups.ts";
import { backupVolumes, restoreVolumes } from "../src/supervisor/volumes.ts";

/**
 * The project volumes in a backup (task 4.4), now that members own their own files (ADR-0171): a
 * file one of them made private is left out and said so, and everything else is still backed up.
 * The supervisor is not root, so the backup runs as an ordinary uid here too: as the test process
 * where that is not root, and through setpriv as uid 1000 where it is.
 */

const root = process.platform === "linux" && process.getuid?.() === 0;
const supported = process.platform !== "win32";

/** A manifest as the api leaves it, before the projects are added. */
function writeManifest(path: string): void {
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: "2026-09-16T03:00:00.000Z",
    perchVersion: "test",
    mode: "team",
    driver: "postgres",
    database: { file: "database.jsonl.gz", tables: 1, rows: 1, bytes: 1, migrations: 1 },
    files: { dir: "files", count: 0, bytes: 0 },
    masterKey: { included: false, fingerprint: "" },
    projects: null,
  };
  writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
}

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "perch-backup-volumes-"));
  chmodSync(dir, 0o777);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!supported)("the project volumes in a backup", () => {
  test("a file the supervisor cannot read is left out; the rest is backed up", async () => {
    const source = join(dir, "projects");
    const project = join(source, "0190f2d0-0000-7000-8000-000000000001", "p");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "shared.txt"), "everyone's\n");
    writeFileSync(join(project, "private.key"), "only mine\n");
    chmodSync(join(project, "private.key"), 0o000);
    for (const path of [source, join(source, "0190f2d0-0000-7000-8000-000000000001"), project]) {
      chmodSync(path, 0o755);
    }
    chmodSync(join(project, "shared.txt"), 0o644);
    const out = join(dir, "backup");
    mkdirSync(out);
    chmodSync(out, 0o777);
    let result: { projects: number; bytes: number };
    if (root) {
      // Root reads everything; the supervisor is uid 1000, so the backup runs as that.
      const script = join(dir, "backup.ts");
      writeFileSync(
        script,
        [
          `import { backupVolumes } from ${JSON.stringify(join(import.meta.dir, "..", "src", "supervisor", "volumes.ts"))};`,
          `import { silentLogger } from ${JSON.stringify(join(import.meta.dir, "..", "src", "logging.ts"))};`,
          "const log = silentLogger();",
          `console.log(JSON.stringify(await backupVolumes(${JSON.stringify(out)}, log, { projects: ${JSON.stringify(source)} })));`,
        ].join("\n"),
      );
      const proc = Bun.spawnSync(
        [
          "setpriv",
          "--reuid=1000",
          "--regid=1000",
          "--clear-groups",
          "--",
          process.execPath,
          script,
        ],
        {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      result = JSON.parse(proc.stdout.toString().trim().split("\n").at(-1) ?? "{}");
    } else {
      const log = silentLogger();
      const warn = spyOn(log, "warn");
      result = await backupVolumes(out, log, { projects: source });
      expect(warn).toHaveBeenCalledTimes(1);
    }
    expect(result.projects).toBe(1);
    expect(result.bytes).toBeGreaterThan(0);
    const listed = Bun.spawnSync(["tar", "-tzf", join(out, "projects.tar.gz")]).stdout.toString();
    expect(listed).toContain("shared.txt");
    expect(listed).not.toContain("private.key");
  }, 60_000);

  test("the archive goes back into an empty volume as it was, and never over a project that is there", async () => {
    const workspace = "0190f2d0-0000-7000-8000-000000000003";
    const source = join(dir, "whole");
    for (const id of ["one", "two"]) {
      const project = join(source, workspace, id);
      mkdirSync(join(project, "bin"), { recursive: true });
      writeFileSync(join(project, "bin", "run"), `#!/bin/sh\necho ${id}\n`);
      chmodSync(join(project, "bin", "run"), 0o755);
      symlinkSync("bin/run", join(project, "latest"));
      // As a runner that isolates members has them (ADR-0171).
      chmodSync(project, 0o2775);
    }
    chmodSync(join(source, workspace), 0o3775);
    const out = join(dir, "whole-backup");
    mkdirSync(out);
    writeManifest(out);
    const taken = await backupVolumes(out, silentLogger(), { projects: source });
    // What the manifest counts is projects, not the workspaces they are in.
    expect(taken.projects).toBe(2);
    expect(readManifest(out).projects?.projects).toBe(2);

    const target = join(dir, "restored");
    await expect(restoreVolumes(out, { projects: target })).rejects.toThrow(/no projects volume/);
    mkdirSync(target);
    expect(await restoreVolumes(out, { projects: target })).toEqual({ projects: 2 });
    const back = join(target, workspace, "one");
    expect(readFileSync(join(back, "bin", "run"), "utf8")).toContain("echo one");
    expect(statSync(join(back, "bin", "run")).mode & 0o777).toBe(0o755);
    expect(readlinkSync(join(back, "latest"))).toBe("bin/run");
    // The files are nobody's in particular now, and the mark that says members own theirs is off, so
    // the next runner gives them to the workspace: `run` could be written by its owner alone.
    for (const one of [join(target, workspace), back]) {
      expect(statSync(one).mode & 0o7777).toBe(0o775);
    }

    writeFileSync(join(back, "unsaved.txt"), "work since then");
    await expect(restoreVolumes(out, { projects: target })).rejects.toThrow(workspace);
    expect(readFileSync(join(back, "unsaved.txt"), "utf8")).toBe("work since then");
    expect(readdirSync(target)).toEqual([workspace]);

    // A damaged archive leaves nothing behind either.
    const archive = join(out, "projects.tar.gz");
    writeFileSync(archive, readFileSync(archive).subarray(0, 100));
    const fresh = join(dir, "fresh");
    mkdirSync(fresh);
    await expect(restoreVolumes(out, { projects: fresh })).rejects.toThrow(/tar/);
    expect(readdirSync(fresh)).toEqual([]);
  }, 60_000);

  test("files that come and go while they are read do not cost the backup", async () => {
    const source = join(dir, "busy");
    const project = join(source, "0190f2d0-0000-7000-8000-000000000002", "p");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "kept.txt"), "kept\n");
    const out = join(dir, "busy-backup");
    mkdirSync(out);
    // An agent at work: a build that writes and removes its files the whole time.
    const work = Bun.spawn(
      ["sh", "-c", "while :; do for i in $(seq 1 60); do echo x > f$i; done; rm -f f*; done"],
      { cwd: project, stdout: "ignore", stderr: "ignore" },
    );
    try {
      // `tar` exits 1 on most of these runs, not on every one.
      for (let run = 0; run < 25; run++) {
        const result = await backupVolumes(out, silentLogger(), { projects: source });
        expect(result.bytes).toBeGreaterThan(0);
      }
    } finally {
      work.kill();
      await work.exited;
    }
    const listed = Bun.spawnSync(["tar", "-tzf", join(out, "projects.tar.gz")]).stdout.toString();
    expect(listed).toContain("kept.txt");
  }, 60_000);
});
