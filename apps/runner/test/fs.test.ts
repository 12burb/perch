import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSON_RPC_ERRORS, type RunnerNotification } from "@perch/events";
import { fsList, fsRead, fsSearch, fsStat, fsWrite, ripgrep, searchBuiltin } from "../src/fs.ts";
import { PolicyDenied, runnerPolicy } from "../src/policy.ts";
import { projectDir } from "../src/projects.ts";

/**
 * Task 1.5: fs.list/read/write/stat/search inside a project, through the policy hook; search is
 * ripgrep when present and the built-in walk otherwise, with the same answers; and the acceptance
 * benchmark: fs.search under 200 ms on a 50k-file repository (asserted with ripgrep, the runner
 * image's engine; the built-in engine is checked for correctness only).
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000dd";
const ctx = { workspace_id: WS, user_id: USER, cap: "test", project: PROJECT } as const;

let root = "";
let dir = "";
const notifications: RunnerNotification[] = [];
const options = () => ({
  root,
  policy: runnerPolicy(),
  notify: (n: RunnerNotification) => notifications.push(n),
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "perch-fs-"));
  dir = projectDir(root, WS, PROJECT);
  mkdirSync(join(dir, "src", "util"), { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Title\nhello world\nHello again\n");
  writeFileSync(join(dir, "src", "index.ts"), "export const x = 1; // hello\n");
  writeFileSync(join(dir, "src", "util", "helpers.ts"), "export function world() {}\n");
  writeFileSync(join(dir, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1a, 0x0a]));
  writeFileSync(join(dir, ".git", "config"), "[core]\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("fs methods (task 1.5)", () => {
  test("list: directories first, then files, with types and sizes", async () => {
    const { entries } = await fsList(options(), { ...ctx, path: "" });
    // Directories first, then files, each group case-insensitively (as file trees show them).
    expect(entries.map((e) => `${e.type}:${e.name}`)).toEqual([
      "dir:.git",
      "dir:src",
      "file:img.png",
      "file:README.md",
    ]);
    const readme = entries.find((e) => e.name === "README.md");
    expect(readme?.size).toBe(Buffer.byteLength("# Title\nhello world\nHello again\n"));
    expect(readme?.mtime).toMatch(/^\d{4}-/);
    const nested = await fsList(options(), { ...ctx, path: "src/util" });
    expect(nested.entries.map((e) => e.name)).toEqual(["helpers.ts"]);
    await expect(fsList(options(), { ...ctx, path: "../" })).rejects.toThrow(/escapes/);
  });

  test("read: text as utf8, binary as base64, big files truncated, directories refused", async () => {
    const text = await fsRead(options(), { ...ctx, path: "README.md" });
    expect(text).toEqual({
      content: "# Title\nhello world\nHello again\n",
      encoding: "utf8",
      size: 32,
      truncated: false,
    });
    const binary = await fsRead(options(), { ...ctx, path: "img.png" });
    expect(binary.encoding).toBe("base64");
    expect(Buffer.from(binary.content, "base64")[0]).toBe(0x89);
    const cut = await fsRead({ ...options(), maxReadBytes: 8 }, { ...ctx, path: "README.md" });
    expect(cut).toEqual({ content: "# Title\n", encoding: "utf8", size: 32, truncated: true });
    await expect(fsRead(options(), { ...ctx, path: "src" })).rejects.toThrow(/not a file/);
    await expect(fsRead(options(), { ...ctx, path: "missing.txt" })).rejects.toThrow();
  });

  test("write: creates and changes files, notifies fs.changed, respects read-only paths", async () => {
    notifications.length = 0;
    expect(await fsWrite(options(), { ...ctx, path: "notes/todo.md", content: "- a\n" })).toEqual({
      bytes: 4,
      version: expect.any(String),
    });
    expect(
      await fsWrite(options(), { ...ctx, path: "notes/todo.md", content: "- a\n- b\n" }),
    ).toEqual({
      bytes: 8,
      version: expect.any(String),
    });
    expect(readFileSync(join(dir, "notes", "todo.md"), "utf8")).toBe("- a\n- b\n");
    expect(notifications).toEqual([
      {
        method: "fs.changed",
        params: { project: PROJECT, paths: ["notes/todo.md"], kind: "create" },
      },
      {
        method: "fs.changed",
        params: { project: PROJECT, paths: ["notes/todo.md"], kind: "change" },
      },
    ]);
    await expect(
      fsWrite(options(), { ...ctx, path: ".git/config", content: "[core]\n\tbad = true\n" }),
    ).rejects.toThrow(PolicyDenied);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe("[core]\n");
    await expect(fsWrite(options(), { ...ctx, path: "../x", content: "" })).rejects.toThrow(
      /escapes/,
    );
  });

  test("stat: what is there, and that something is not", async () => {
    expect(await fsStat(options(), { ...ctx, path: "src" })).toMatchObject({
      exists: true,
      type: "dir",
    });
    expect(await fsStat(options(), { ...ctx, path: "README.md" })).toMatchObject({
      exists: true,
      type: "file",
      size: 32,
    });
    expect(await fsStat(options(), { ...ctx, path: "nope" })).toEqual({ exists: false });
  });

  test("search: literal by default, regex on request, globs, case, limits, both engines agree", async () => {
    // Smart case: an all-lowercase query matches any case; a capital makes it exact.
    const hello = await fsSearch(options(), { ...ctx, query: "hello" });
    expect(hello.matches).toEqual([
      { path: "README.md", line: 2, column: 1, text: "hello world" },
      { path: "README.md", line: 3, column: 1, text: "Hello again" },
      { path: "src/index.ts", line: 1, column: 24, text: "export const x = 1; // hello" },
    ]);
    expect(hello.truncated).toBe(false);
    expect(hello.engine).toBe(ripgrep() ? "ripgrep" : "builtin");

    const insensitive = await fsSearch(options(), { ...ctx, query: "HELLO", ignoreCase: true });
    expect(insensitive.matches).toEqual(hello.matches);
    const smartCase = await fsSearch(options(), { ...ctx, query: "Hello" });
    expect(smartCase.matches.map((m) => `${m.path}:${m.line}`)).toEqual(["README.md:3"]);

    const glob = await fsSearch(options(), { ...ctx, query: "hello", glob: "*.ts" });
    expect(glob.matches.map((m) => m.path)).toEqual(["src/index.ts"]);

    const regex = await fsSearch(options(), { ...ctx, query: "wor.d", regex: true });
    expect(regex.matches.map((m) => `${m.path}:${m.line}:${m.column}`)).toEqual([
      "README.md:2:7",
      "src/util/helpers.ts:1:17",
    ]);
    const literalDot = await fsSearch(options(), { ...ctx, query: "wor.d" });
    expect(literalDot.matches).toEqual([]);

    const limited = await fsSearch(options(), {
      ...ctx,
      query: "hello",
      ignoreCase: true,
      limit: 2,
    });
    expect(limited.matches.length).toBe(2);
    expect(limited.truncated).toBe(true);

    // The built-in engine answers the same as ripgrep (the fallback for machines without rg).
    const builtin = searchBuiltin(dir, { ...ctx, query: "hello" }, 500);
    expect(builtin.matches).toEqual(hello.matches);
    expect(searchBuiltin(dir, { ...ctx, query: "Hello" }, 500).matches).toEqual(smartCase.matches);
    expect(searchBuiltin(dir, { ...ctx, query: "wor.d", regex: true }, 500).matches).toEqual(
      regex.matches,
    );
    expect(await fsSearch(options(), { ...ctx, query: "" })).toMatchObject({ matches: [] });
  });

  test("a match is shown with what is around it, however long its line is", async () => {
    const long = `${"é".repeat(500_000)}needle${"b".repeat(500_000)}`;
    writeFileSync(join(dir, "app.min.js"), `first\n${long}\n`);
    const query = { ...ctx, query: "needle", glob: "*.js" };
    const found = await fsSearch(options(), query);
    expect(found.matches).toHaveLength(1);
    const [match] = found.matches;
    expect(match).toMatchObject({ path: "app.min.js", line: 2, column: 500_001 });
    expect(match?.text).toMatch(/^…é+needleb+…$/);
    expect(match?.text.length).toBeLessThanOrEqual(502);
    expect(searchBuiltin(dir, query, 500).matches).toEqual(found.matches);
    rmSync(join(dir, "app.min.js"));
  });

  test("a pattern that cannot be searched for is an error, not an empty answer", async () => {
    const code = (wrong: Promise<unknown>) => wrong.catch((e: { code?: number }) => e.code);
    const asked = { ...ctx, query: "foo(", regex: true };
    expect(await code(fsSearch(options(), asked))).toBe(JSON_RPC_ERRORS.invalidParams);
    expect(await code((async () => searchBuiltin(dir, asked, 500))())).toBe(
      JSON_RPC_ERRORS.invalidParams,
    );
    if (!ripgrep()) return;
    await expect(fsSearch(options(), asked)).rejects.toThrow(/unclosed group/);
    const glob = { ...ctx, query: "hello", glob: "{a" };
    expect(await code(fsSearch(options(), glob))).toBe(JSON_RPC_ERRORS.invalidParams);
  });

  test("a folder with more in it than one answer holds is cut, for whoever takes one that is", async () => {
    const many = join(dir, "many");
    mkdirSync(many);
    for (let i = 0; i < 30; i++) writeFileSync(join(many, `${i}`.padStart(2, "0")), "");
    const limited = { ...options(), listLimit: 20 };
    const cut = await fsList(limited, { ...ctx, path: "many", cut: true });
    expect(cut.truncated).toBe(true);
    expect(cut.entries.map((one) => one.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `${i}`.padStart(2, "0")),
    );
    // Whoever has not said that they look at `truncated` gets all of it, or an error.
    const all = await fsList(limited, { ...ctx, path: "many" });
    expect(all.entries).toHaveLength(30);
    expect(all).not.toHaveProperty("truncated");
    expect(await fsList(limited, { ...ctx, path: "", cut: true })).toMatchObject({
      truncated: false,
    });
    rmSync(many, { recursive: true });
  });

  test("a query beginning with a dash is text to search for, not an option (ADR-0164)", async () => {
    writeFileSync(join(dir, "options.txt"), "run it with --version first\n");
    const literal = await fsSearch(options(), { ...ctx, query: "--version" });
    expect(literal.matches.map((m) => m.path)).toEqual(["options.txt"]);
    const absent = await fsSearch(options(), { ...ctx, query: "--no-such-text" });
    expect(absent.matches).toEqual([]);
    const globbed = await fsSearch(options(), { ...ctx, query: "--version", glob: "--nothing" });
    expect(globbed.matches).toEqual([]);
    rmSync(join(dir, "options.txt"));
  });

  test.skipIf(process.platform === "win32")(
    "a link is followed no further than the project, and never on a write (ADR-0164)",
    async () => {
      const elsewhere = mkdtempSync(join(tmpdir(), "perch-fs-elsewhere-"));
      writeFileSync(join(elsewhere, "note.txt"), "outside the project\n");
      symlinkSync(join(elsewhere, "note.txt"), join(dir, "note-link.txt"));
      symlinkSync(join(dir, ".git"), join(dir, "git-link"));
      try {
        await expect(fsRead(options(), { ...ctx, path: "note-link.txt" })).rejects.toThrow(
          /through a link/,
        );
        await expect(
          fsWrite(options(), { ...ctx, path: "git-link/config", content: "[core]\n" }),
        ).rejects.toThrow(/link/);
        expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe("[core]\n");
        // A link that stays inside the project is fine to read through.
        symlinkSync(join(dir, "README.md"), join(dir, "readme-link.md"));
        const through = await fsRead(options(), { ...ctx, path: "readme-link.md" });
        expect(through.content).toContain("hello world");
      } finally {
        for (const name of ["note-link.txt", "git-link", "readme-link.md"]) {
          rmSync(join(dir, name), { force: true });
        }
        rmSync(elsewhere, { recursive: true, force: true });
      }
    },
  );

  test("a read stops at the cap instead of reading the whole file first", async () => {
    const capped = await fsRead({ ...options(), maxReadBytes: 7 }, { ...ctx, path: "README.md" });
    expect(capped.content).toBe("# Title");
    expect(capped.truncated).toBe(true);
    expect(capped.size).toBe(Buffer.byteLength("# Title\nhello world\nHello again\n"));
  });

  test("acceptance: fs.search under 200 ms on a 50k-file repository", async () => {
    const bigRoot = mkdtempSync(join(tmpdir(), "perch-fs-bench-"));
    const bigProject = "0190f2d0-0000-7000-8000-0000000000ee";
    const big = projectDir(bigRoot, WS, bigProject);
    const dirs = 500;
    const perDir = 100;
    let needles = 0;
    for (let d = 0; d < dirs; d++) {
      const sub = join(big, "src", `module-${String(d).padStart(3, "0")}`);
      mkdirSync(sub, { recursive: true });
      for (let f = 0; f < perDir; f++) {
        const index = d * perDir + f;
        const needle = index % 2000 === 0 ? "perch_needle_42" : "plain";
        if (needle !== "plain") needles += 1;
        writeFileSync(
          join(sub, `file-${f}.ts`),
          `// file ${index}\nexport const value${f} = ${index};\nconst marker = "${needle}";\n`,
        );
      }
    }
    expect(needles).toBe(25);
    try {
      const opts = { root: bigRoot, policy: runnerPolicy() };
      const params = { ...ctx, project: bigProject, query: "perch_needle_42" };
      await fsSearch(opts, params); // warm the page cache once, as a second search on a repo would be
      const timings: number[] = [];
      let last = await fsSearch(opts, params);
      for (let i = 0; i < 3; i++) {
        last = await fsSearch(opts, params);
        timings.push(last.tookMs);
      }
      expect(last.matches.length).toBe(25);
      expect(last.truncated).toBe(false);
      const best = Math.min(...timings);
      console.log(`fs.search over 50,000 files: ${timings.join("/")} ms (${last.engine})`);
      // The budget holds on Linux, the runner image's platform (~110–140 ms on ripgrep, asserted
      // in CI's check job); GitHub's macOS VMs walk 50k files in ~650 ms and Windows runs the
      // built-in engine, so those platforms check correctness and report the timing (ADR-0070).
      if (last.engine === "ripgrep" && process.platform === "linux") {
        expect(best).toBeLessThan(200);
      }
    } finally {
      rmSync(bigRoot, { recursive: true, force: true });
    }
    expect(existsSync(bigRoot)).toBe(false);
  }, 240_000);
});

describe("a file is saved as it was opened", () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

  test("a byte-order mark stays: not in the text, and back in the file with the next write", async () => {
    const path = join(dir, "names.csv");
    const before = Buffer.concat([BOM, Buffer.from("name;città\r\n")]);
    writeFileSync(path, before);
    const { content } = await fsRead(options(), { ...ctx, path: "names.csv" });
    expect(content).toBe("name;città\r\n");
    await fsWrite(options(), { ...ctx, path: "names.csv", content });
    expect(readFileSync(path).equals(before)).toBe(true);
    // Text that brings its own has one, not two; bytes are written as they are.
    await fsWrite(options(), { ...ctx, path: "names.csv", content: `\uFEFF${content}` });
    expect(readFileSync(path).equals(before)).toBe(true);
    await fsWrite(options(), {
      ...ctx,
      path: "names.csv",
      content: Buffer.from("plain").toString("base64"),
      encoding: "base64",
    });
    expect(readFileSync(path, "utf8")).toBe("plain");
    // And a file that has none gets none.
    await fsWrite(options(), { ...ctx, path: "names.csv", content: "still plain" });
    expect(readFileSync(path, "utf8")).toBe("still plain");
  });

  test("a large text is text wherever the cut falls", async () => {
    // Three bytes a letter: of these three, two are cut inside one.
    for (const lead of ["", "a", "ab"]) {
      writeFileSync(join(dir, "big.log"), `${lead}${"日本語".repeat(10)}`);
      const read = await fsRead(
        { ...options(), maxReadBytes: 32 },
        { ...ctx, path: "big.log", version: true },
      );
      expect(read).toMatchObject({ encoding: "utf8", truncated: true });
      expect(`${lead}${"日本語".repeat(10)}`.startsWith(read.content)).toBe(true);
      expect(read.content.length).toBeGreaterThan(8);
      // Only part of it was read, so there is no version of it to save against.
      expect(read.version).toBeUndefined();
    }
    // What is not text is still not text, cut or whole.
    writeFileSync(join(dir, "big.log"), Buffer.from([0x61, 0xff, 0x62, 0x63, 0xe6]));
    for (const maxReadBytes of [4, 5]) {
      const read = await fsRead({ ...options(), maxReadBytes }, { ...ctx, path: "big.log" });
      expect(read.encoding).toBe("base64");
    }
  });

  test("a write says what it was based on, and is refused when the file is not that any more", async () => {
    const at = { ...ctx, path: "shared.txt" };
    const path = join(dir, "shared.txt");
    writeFileSync(path, "one\n");
    const { version } = await fsRead(options(), { ...at, version: true });
    expect(version).toBeString();
    // The same bytes again are the same version, whatever the clock says.
    writeFileSync(path, "one\n");
    const mine = await fsWrite(options(), { ...at, content: "mine\n", if_match: version });
    expect((await fsRead(options(), { ...at, version: true })).version).toBe(mine.version);

    writeFileSync(path, "by the agent\n");
    const late = fsWrite(options(), { ...at, content: "mine 2\n", if_match: mine.version });
    await expect(late).rejects.toMatchObject({ code: JSON_RPC_ERRORS.conflict });
    expect(readFileSync(path, "utf8")).toBe("by the agent\n");
    // One that grew past what a read hands over is another file as well.
    writeFileSync(path, "x".repeat(64));
    const grown = fsWrite(
      { ...options(), maxReadBytes: 32 },
      { ...at, content: "mine 2\n", if_match: mine.version },
    );
    await expect(grown).rejects.toMatchObject({ code: JSON_RPC_ERRORS.conflict });

    // Gone is changed too, and null is "there is no file yet".
    rmSync(path);
    const gone = fsWrite(options(), { ...at, content: "mine 2\n", if_match: mine.version });
    await expect(gone).rejects.toMatchObject({ code: JSON_RPC_ERRORS.conflict });
    expect(existsSync(path)).toBe(false);
    await fsWrite(options(), { ...at, content: "mine 2\n", if_match: null });
    expect(readFileSync(path, "utf8")).toBe("mine 2\n");
    const again = fsWrite(options(), { ...at, content: "mine 3\n", if_match: null });
    await expect(again).rejects.toMatchObject({ code: JSON_RPC_ERRORS.conflict });
    // Text that grew past what a read hands over has no version either way: naming the one a write
    // gave would refuse every save after it, with nobody else about.
    const large = { ...options(), maxReadBytes: 32 };
    expect(await fsWrite(large, { ...at, content: "x".repeat(33) })).toEqual({ bytes: 33 });
    // Nobody who asks for nothing is held up.
    await fsWrite(options(), { ...at, content: "whatever\n" });
    expect(readFileSync(path, "utf8")).toBe("whatever\n");
  });
});

describe("a write keeps the file's permissions", () => {
  test.skipIf(process.platform === "win32")(
    "a script saved from the editor stays executable",
    async () => {
      const path = join(dir, "deploy.sh");
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
      chmodSync(path, 0o755);
      await fsWrite(options(), { ...ctx, path: "deploy.sh", content: "#!/bin/sh\necho hi\n" });
      expect(readFileSync(path, "utf8")).toContain("echo hi");
      expect(statSync(path).mode & 0o777).toBe(0o755);
    },
  );
});
