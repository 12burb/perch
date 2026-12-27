import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { simpleGit } from "simple-git";
import { createServices, defaultHandlers, implementedMethods } from "../src/handlers.ts";
import {
  cloneEnv,
  gitAuth,
  projectDir,
  projectsRoot,
  readProjectFiles,
  removeProject,
  resolveInside,
  runPostCreate,
  scrubUrl,
  setupProject,
  worktreesDir,
  writeProjectFile,
} from "../src/projects.ts";
import { createStreamPair } from "../src/streams.ts";

/**
 * Task 1.4: a project on a runner is a directory created empty, from a clone, or from uploads;
 * the runner reads .perch/project.json and devcontainer.json back and runs postCreateCommand.
 * Clone credentials reach git through its credential helper or GIT_SSH_COMMAND, never argv.
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000dd";
const ctx = { workspace_id: WS, user_id: USER, cap: "test", project: PROJECT } as const;

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository to clone from, with a config file, a JSONC devcontainer, and a postCreateCommand. */
async function upstream(): Promise<string> {
  const dir = tmp("perch-upstream-");
  const git = simpleGit({ baseDir: dir });
  await git.init(["--initial-branch", "trunk"]);
  await git.addConfig("user.email", "test@example.com");
  await git.addConfig("user.name", "Perch tests");
  mkdirSync(join(dir, ".perch"), { recursive: true });
  mkdirSync(join(dir, ".devcontainer"), { recursive: true });
  writeFileSync(
    join(dir, ".perch", "project.json"),
    JSON.stringify({ name: "hello", engine: "codex" }),
  );
  writeFileSync(
    join(dir, ".devcontainer", "devcontainer.json"),
    `{
  // JSONC: comments and a trailing comma are allowed here
  "name": "hello",
  "postCreateCommand": "echo created > created.txt",
}
`,
  );
  writeFileSync(join(dir, "README.md"), "# hello\n");
  await git.add(".");
  await git.commit("initial");
  return dir;
}

describe("projects on a runner", () => {
  test("projects live under PERCH_PROJECTS_DIR, else /data/projects, one directory per project", () => {
    expect(projectsRoot({})).toBe("/data/projects");
    expect(projectsRoot({ PERCH_PROJECTS_DIR: "/srv/p" })).toBe("/srv/p");
    expect(projectDir("/srv/p", WS, PROJECT)).toBe(join("/srv/p", WS, PROJECT));
  });

  test("resolveInside keeps paths in the project and refuses escapes", () => {
    const dir = join(tmpdir(), "proj");
    expect(resolveInside(dir, "src/index.ts")).toBe(join(dir, "src", "index.ts"));
    expect(resolveInside(dir, "./a/../b")).toBe(join(dir, "b"));
    expect(() => resolveInside(dir, "../secret")).toThrow(/escapes/);
    expect(() => resolveInside(dir, "a/../../secret")).toThrow(/escapes/);
    expect(() => resolveInside(dir, "/etc/passwd")).toThrow(/escapes/);
  });

  test("a token goes through git's credential helper via the environment, never the command line", () => {
    const origin = { scheme: "https" as const, host: "github.com" };
    const auth = gitAuth({ kind: "token", token: "ghp_secret" }, undefined, origin);
    expect(auth.config.join("\n")).not.toContain("ghp_secret");
    // Every other helper is dropped, and Perch's answers for the remote's host only (ADR-0171).
    expect(auth.config).toContain("credential.helper=");
    expect(
      auth.config.some((entry) => entry.startsWith("credential.https://github.com.helper=")),
    ).toBe(true);
    expect(auth.env.PERCH_GIT_SECRET).toBe("ghp_secret");
    expect(auth.env.PERCH_GIT_USERNAME).toBe("x-access-token");
    expect(auth.env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(
      gitAuth({ kind: "token", username: "oauth2", token: "t" }, undefined, origin).env
        .PERCH_GIT_USERNAME,
    ).toBe("oauth2");
  });

  test("a deploy key goes through GIT_SSH_COMMAND with a key file and no prompts", () => {
    const auth = gitAuth({ kind: "ssh", privateKey: "PRIVATE" }, "/tmp/k/id");
    expect(auth.env.GIT_SSH_COMMAND).toContain('-i "/tmp/k/id"');
    expect(auth.env.GIT_SSH_COMMAND).toContain("BatchMode=yes");
    expect(auth.env.GIT_SSH_COMMAND).not.toContain("PRIVATE");
    expect(() => gitAuth({ kind: "ssh", privateKey: "PRIVATE" })).toThrow(/key file/);
    expect(auth.config).toContain("core.hooksPath=/dev/null");
    expect(auth.config).toContain("protocol.ssh.allow=always");
    expect(gitAuth(undefined)).toEqual({ config: [], env: {} });
  });

  test("git never inherits the host's askpass, ssh, or config overrides", () => {
    const env = cloneEnv(
      {
        PATH: "/bin",
        HOME: "/home/x",
        GIT_ASKPASS: "/evil",
        SSH_ASKPASS: "/evil",
        GIT_SSH_COMMAND: "evil",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_DIR: "/elsewhere",
        GIT_EDITOR: "vim",
        EDITOR: "vim",
        VISUAL: "vim",
        GIT_PAGER: "less",
        UNSET: undefined,
      },
      { PERCH_GIT_SECRET: "t" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      PERCH_GIT_SECRET: "t",
    });
    expect(scrubUrl("fatal: unable to access 'https://u:tok@example.com/r.git/'")).toBe(
      "fatal: unable to access 'https://***@example.com/r.git/'",
    );
    expect(scrubUrl("ssh://git@example.com/r.git")).toBe("ssh://***@example.com/r.git");
  });

  test("git and postCreateCommand never see the runner's own secrets (AGENTS.md §1.6)", async () => {
    // git: blanked underneath, so a repository's hooks cannot read them; what git is given on
    // purpose (the credential helper's own names) stays.
    const env = cloneEnv(
      { PATH: "/usr/bin", PERCH_RUNNER_TOKEN: "prt_secret", PERCH_API_URL: "http://api.internal" },
      { PERCH_GIT_SECRET: "ghp_for_the_helper" },
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      PERCH_RUNNER_TOKEN: "",
      PERCH_API_URL: "",
      PERCH_GIT_SECRET: "ghp_for_the_helper",
      GIT_TERMINAL_PROMPT: "0",
    });
    // postCreateCommand: the same, from the runner's real environment.
    const before = process.env.PERCH_RUNNER_TOKEN;
    process.env.PERCH_RUNNER_TOKEN = "prt_leaked";
    try {
      const dir = mkdtempSync(join(tmpdir(), "perch-post-create-"));
      const result = await runPostCreate(dir, "echo tok=[$PERCH_RUNNER_TOKEN]", 10_000);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("tok=[");
      expect(result.output).not.toContain("prt_leaked");
    } finally {
      if (before === undefined) delete process.env.PERCH_RUNNER_TOKEN;
      else process.env.PERCH_RUNNER_TOKEN = before;
    }
  });

  test("readProjectFiles reads JSON config and JSONC devcontainer, and reports parse errors", async () => {
    const dir = tmp("perch-files-");
    expect(await readProjectFiles(dir)).toEqual({ config: null, devcontainer: null });
    mkdirSync(join(dir, ".perch"));
    writeFileSync(join(dir, ".perch", "project.json"), "{ not json");
    writeFileSync(join(dir, ".devcontainer.json"), '{ "image": "x" /* c */ }');
    const files = await readProjectFiles(dir);
    expect(files.config).toBeNull();
    expect(files.configError).toMatch(/^\.perch\/project\.json: /);
    expect(files.devcontainer).toEqual({ image: "x" });
    expect(files.devcontainerError).toBeUndefined();
  });

  test.skipIf(process.platform === "win32")(
    "readProjectFiles does not leave the project through a link, and says so",
    async () => {
      const outside = tmp("perch-outside-");
      writeFileSync(join(outside, "login.json"), '{"login":"somebodys-own"}');
      const dir = tmp("perch-files-");
      mkdirSync(join(dir, ".perch"));
      mkdirSync(join(dir, ".devcontainer"));
      // Relative, as a repository would carry it: it needs to know nobody's name.
      const link = relative(join(dir, ".devcontainer"), join(outside, "login.json"));
      symlinkSync(link, join(dir, ".devcontainer", "devcontainer.json"));
      symlinkSync(link, join(dir, ".perch", "project.json"));
      const files = await readProjectFiles(dir);
      expect(files.devcontainer).toBeNull();
      expect(files.devcontainerError).toMatch(/^\.devcontainer\/devcontainer\.json: .*link/);
      expect(files.config).toBeNull();
      expect(files.configError).toMatch(/^\.perch\/project\.json: .*link/);
      expect(JSON.stringify(files)).not.toContain("somebodys-own");
      // A directory on the way that is a link is the same thing.
      rmSync(join(dir, ".devcontainer"), { recursive: true });
      writeFileSync(join(outside, "devcontainer.json"), '{"login":"somebodys-own"}');
      symlinkSync(outside, join(dir, ".devcontainer"));
      expect(JSON.stringify(await readProjectFiles(dir))).not.toContain("somebodys-own");
      // One that stays in the project is a file of the project's.
      rmSync(join(dir, ".devcontainer"));
      writeFileSync(join(dir, "shared.json"), '{"name":"ours"}');
      symlinkSync("shared.json", join(dir, ".devcontainer.json"));
      expect((await readProjectFiles(dir)).devcontainer).toEqual({ name: "ours" });
    },
  );

  test("readProjectFiles reads a file, not a directory or a dump, and says which it met", async () => {
    const dir = tmp("perch-files-");
    mkdirSync(join(dir, ".perch", "project.json"), { recursive: true });
    writeFileSync(join(dir, ".devcontainer.json"), `{"name":"${"x".repeat(300 * 1024)}"}`);
    const files = await readProjectFiles(dir);
    expect(files.config).toBeNull();
    expect(files.configError).toMatch(/^\.perch\/project\.json: .*not a file/);
    expect(files.devcontainer).toBeNull();
    expect(files.devcontainerError).toMatch(/^\.devcontainer\.json: .*larger than 256 KB/);
  });

  /**
   * What a path that never ends or never answers does is stop the event loop, this test's too, so
   * each read is made by a process of its own that can be given up on.
   */
  test.skipIf(process.platform === "win32")(
    "a pipe or a device where a file should be does not stop the runner",
    async () => {
      const dir = tmp("perch-files-");
      mkdirSync(join(dir, ".perch"));
      const config = join(dir, ".perch", "project.json");
      const probe = join(dir, "probe.ts");
      const module = (name: string) => JSON.stringify(join(import.meta.dir, "..", "src", name));
      writeFileSync(
        probe,
        [
          `import { readProjectFiles } from ${module("projects.ts")};`,
          `const files = await readProjectFiles(${JSON.stringify(dir)});`,
          "console.log(JSON.stringify(files));",
        ].join("\n"),
      );
      const read = () => {
        const proc = Bun.spawnSync([process.execPath, probe], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 8_000,
          killSignal: "SIGKILL",
        });
        return proc.exitCode === 0 ? JSON.parse(proc.stdout.toString()) : null;
      };
      expect(Bun.spawnSync(["mkfifo", config]).exitCode).toBe(0);
      expect(read()).toMatchObject({
        config: null,
        configError: expect.stringMatching(/not a file/),
      });
      rmSync(config);
      symlinkSync("/dev/zero", config);
      expect(read()).toMatchObject({ config: null, configError: expect.stringMatching(/link/) });
    },
    30_000,
  );

  test("an empty project is a fresh repository on the requested default branch", async () => {
    const root = tmp("perch-projects-");
    const result = await setupProject(
      { root },
      { ...ctx, source: { kind: "empty", defaultBranch: "develop" } },
    );
    expect(result.path).toBe(projectDir(root, WS, PROJECT));
    expect(existsSync(join(result.path, ".git"))).toBe(true);
    expect(result.defaultBranch).toBe("develop");
    expect(result.head).toBeNull();
    expect(result.config).toBeNull();
    expect(result.postCreate).toBeUndefined();
  }, 30_000);

  test("a clone brings the files, reads both config files, and runs postCreateCommand", async () => {
    const root = tmp("perch-projects-");
    const source = await upstream();
    const result = await setupProject(
      { root, postCreateTimeoutMs: 30_000 },
      { ...ctx, source: { kind: "clone", url: source } },
    );
    // git on Windows may check out with CRLF (core.autocrlf); the content is what matters.
    expect(readFileSync(join(result.path, "README.md"), "utf8").replace(/\r\n/g, "\n")).toBe(
      "# hello\n",
    );
    expect(result.defaultBranch).toBe("trunk");
    expect(result.head).toMatch(/^[0-9a-f]{40}$/);
    expect(result.config).toEqual({ name: "hello", engine: "codex" });
    expect(result.devcontainer).toMatchObject({ name: "hello" });
    expect(result.postCreate?.exitCode).toBe(0);
    expect(readFileSync(join(result.path, "created.txt"), "utf8").trim()).toBe("created");
  }, 30_000);

  test("postCreate: false skips the command; a failing command is reported, not thrown", async () => {
    const root = tmp("perch-projects-");
    const source = await upstream();
    const skipped = await setupProject(
      { root },
      { ...ctx, source: { kind: "clone", url: source }, postCreate: false },
    );
    expect(skipped.postCreate).toBeUndefined();
    expect(existsSync(join(skipped.path, "created.txt"))).toBe(false);

    const git = simpleGit({ baseDir: source });
    writeFileSync(
      join(source, ".devcontainer", "devcontainer.json"),
      '{ "postCreateCommand": ["sh", "-c", "echo boom >&2; exit 3"] }',
    );
    await git.add(".");
    await git.commit("break post create");
    const failed = await setupProject({ root }, { ...ctx, source: { kind: "clone", url: source } });
    expect(failed.postCreate?.exitCode).toBe(3);
    expect(failed.postCreate?.output).toContain("boom");
  }, 30_000);

  test("a clone of a missing repository fails with git's message and leaves no directory", async () => {
    const root = tmp("perch-projects-");
    await expect(
      setupProject({ root }, { ...ctx, source: { kind: "clone", url: join(root, "nope.git") } }),
    ).rejects.toThrow();
    expect(existsSync(projectDir(root, WS, PROJECT))).toBe(false);
  }, 30_000);

  test("uploads write utf8 or base64 content inside the project only", async () => {
    const root = tmp("perch-projects-");
    await setupProject({ root }, { ...ctx, source: { kind: "upload" } });
    expect(await writeProjectFile({ root }, { ...ctx, path: "src/a.txt", content: "hi" })).toEqual({
      bytes: 2,
    });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeProjectFile(
      { root },
      { ...ctx, path: "img.png", content: png.toString("base64"), encoding: "base64" },
    );
    const dir = projectDir(root, WS, PROJECT);
    expect(readFileSync(join(dir, "src", "a.txt"), "utf8")).toBe("hi");
    expect(readFileSync(join(dir, "img.png"))).toEqual(png);
    await expect(
      writeProjectFile({ root }, { ...ctx, path: "../outside.txt", content: "x" }),
    ).rejects.toThrow(/escapes/);
    await expect(
      writeProjectFile(
        { root },
        { ...ctx, project: "0190f2d0-0000-7000-8000-0000000000ee", path: "a", content: "x" },
      ),
    ).rejects.toThrow(/does not exist/);
  });

  test("removeProject deletes the directory and says whether there was one", async () => {
    const root = tmp("perch-projects-");
    await setupProject({ root }, { ...ctx, source: { kind: "empty" } });
    expect(await removeProject({ root }, ctx)).toEqual({ removed: true });
    expect(existsSync(projectDir(root, WS, PROJECT))).toBe(false);
    expect(await removeProject({ root }, ctx)).toEqual({ removed: false });
  });

  test("the default handlers implement project.setup, project.remove, and fs.write", () => {
    const methods = implementedMethods(defaultHandlers({ projects: { root: "/x" } }));
    expect(methods).toEqual(
      expect.arrayContaining(["ports.list", "project.setup", "project.remove", "fs.write"]),
    );
  });

  test.skipIf(process.platform === "win32")(
    "a postCreateCommand past its budget is stopped with everything it started",
    async () => {
      const dir = tmp("perch-post-create-");
      const started = performance.now();
      // Two commands, so the shell stays the parent and its child holds the output pipe.
      const result = await runPostCreate(dir, "echo begun; sleep 20; echo late", 500);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain("begun");
      expect(result.output).toContain("stopped after");
    },
    30_000,
  );

  test.skipIf(process.platform === "win32")(
    "removing a project ends what runs in it, and nothing of its neighbour's",
    async () => {
      const root = tmp("perch-ending-");
      const services = createServices({ projects: { root }, pty: { graceMs: 60_000 } });
      const neighbour = "0190f2d0-0000-7000-8000-0000000000ee";
      const { handlers } = services;
      /** Goes on by itself, outside the project's directory, until somebody ends it. */
      const beat = (file: string) =>
        `while [ -d '${root}' ]; do date +%s%N >> '${root}/${file}'; sleep 0.05; done`;
      const size = (file: string) => Bun.file(join(root, file)).size;
      const until = async (done: () => boolean) => {
        const deadline = Date.now() + 15_000;
        while (!done() && Date.now() < deadline) await Bun.sleep(25);
        expect(done()).toBe(true);
      };
      const terminal = async (project: string, file: string) => {
        const opened = (await handlers["pty.open"]?.({
          ...ctx,
          user: ctx.user_id,
          cols: 80,
          rows: 24,
          cwd: join(WS, project),
        })) as { stream_token: string; pty_id: string };
        const pair = createStreamPair();
        services.ptys.attachToken(opened.stream_token, pair.b);
        await new Promise<void>((resolve) => pair.a.onMessage(() => resolve()));
        // What is typed before the shell has drawn itself can be lost.
        for (let turn = 0; size(file) === 0 && turn < 10; turn++) {
          pair.a.send(`(${beat(file)}) &\r`);
          await Bun.sleep(1_000);
        }
        return pair.a;
      };
      try {
        for (const project of [PROJECT, neighbour]) {
          await setupProject({ root }, { ...ctx, project, source: { kind: "empty" } });
        }
        const stream = await terminal(PROJECT, "terminal");
        const theirs = await terminal(neighbour, "neighbour");
        await handlers["preview.start"]?.({ ...ctx, command: beat("preview") });
        const checks = handlers.exec?.({ ...ctx, command: beat("exec"), timeout: 60_000 });
        await handlers["mcp.spawn"]?.({ ...ctx, command: "sh", args: ["-c", beat("mcp")] });
        const files = ["terminal", "preview", "exec", "mcp"];
        await until(() => files.every((file) => size(file) > 0));

        expect(await handlers["project.remove"]?.(ctx)).toEqual({ removed: true });
        await until(() => stream.closed);
        expect(theirs.closed).toBe(false);
        if (process.platform === "linux") await checks;
        const now = files.map(size);
        const others = size("neighbour");
        await Bun.sleep(400);
        // Which process an `exec` is, only Linux says; elsewhere it ends with its own budget.
        const told = files.filter((one) => one !== "exec" || process.platform === "linux");
        for (const one of told)
          expect([one, size(one)]).toEqual([one, now[files.indexOf(one)] ?? 0]);
        expect(size("neighbour")).toBeGreaterThan(others);
        expect(await handlers["preview.status"]?.(ctx)).toMatchObject({ running: false });
      } finally {
        await handlers["project.remove"]?.({ ...ctx, project: neighbour });
        services.close();
      }
    },
    60_000,
  );

  test("a project is removed though something in it would not end", async () => {
    const root = tmp("perch-stubborn-");
    const services = createServices({ projects: { root } });
    try {
      const { path } = await setupProject({ root }, { ...ctx, source: { kind: "empty" } });
      services.sessions.endProject = () => Promise.reject(new Error("it will not"));
      expect(await services.handlers["project.remove"]?.(ctx)).toEqual({ removed: true });
      expect(existsSync(path)).toBe(false);
    } finally {
      services.close();
    }
  }, 30_000);

  test("removing a project removes its worktrees too", async () => {
    const root = tmp("perch-projects-");
    await setupProject({ root }, { ...ctx, source: { kind: "empty" } });
    const worktrees = worktreesDir(projectDir(root, WS, PROJECT));
    mkdirSync(join(worktrees, "perch-one"), { recursive: true });
    writeFileSync(join(worktrees, "perch-one", "code.ts"), "export {};\n");
    await removeProject({ root }, ctx);
    expect(existsSync(worktrees)).toBe(false);
  });
});
