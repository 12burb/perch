import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectConfigSchema } from "@perch/db";
import { STACKS, stackById, stackFiles } from "../src/stacks.ts";

/**
 * The starter stacks (task 4.8): four of them, each a project that runs.
 *
 * The test that matters is the last one: a stack's `.perch/project.json` has to be a document
 * Perch itself accepts, or the project it makes has a preview nobody can start.
 */

describe("starter stacks (task 4.8)", () => {
  test("four of them, each with an id, a port and a command", () => {
    expect(STACKS.map((stack) => stack.id)).toEqual([
      "bun-api",
      "next-app",
      "python-api",
      "static-site",
    ]);
    for (const stack of STACKS) {
      expect(stack.name, stack.id).toMatch(/\S/);
      expect(stack.description, stack.id).toMatch(/\S/);
      expect(stack.tags.length, stack.id).toBeGreaterThan(0);
      expect(stack.port, stack.id).toBeGreaterThan(0);
      expect(stack.dev, stack.id).toMatch(/\S/);
    }
    expect(stackById("bun-api")?.name).toBe("Bun API");
    expect(stackById("nothing-here")).toBeUndefined();
  });

  test("every file has a relative path and something in it", () => {
    for (const stack of STACKS) {
      const files = stackFiles(stack);
      expect(files.length, stack.id).toBeGreaterThan(2);
      for (const file of files) {
        expect(file.path, stack.id).not.toStartWith("/");
        expect(file.path, stack.id).not.toContain("..");
        expect(file.content.length, `${stack.id}:${file.path}`).toBeGreaterThan(0);
      }
      // A README and a project document, always: one for the person, one for Perch.
      expect(Object.keys(stack.files), stack.id).toContain("README.md");
      expect(Object.keys(stack.files), stack.id).toContain(".perch/project.json");
    }
  });

  test("every dependency is pinned exactly, the way this repository pins everything", () => {
    for (const stack of STACKS) {
      const manifest = stack.files["package.json"];
      if (manifest) {
        const parsed = JSON.parse(manifest) as { dependencies?: Record<string, string> };
        for (const [name, version] of Object.entries(parsed.dependencies ?? {})) {
          expect(version, `${stack.id}:${name}`).toMatch(/^\d+\.\d+\.\d+$/);
        }
      }
      const pyproject = stack.files["pyproject.toml"];
      if (pyproject) {
        expect(pyproject, stack.id).not.toContain(">=0");
        expect(pyproject, stack.id).toContain("==");
      }
    }
  });

  test("the static site is served from any path, a home with a space and an accent included", async () => {
    const home = mkdtempSync(join(tmpdir(), "José Smith "));
    const site = join(home, "site");
    const stack = stackById("static-site");
    for (const file of stackFiles(stack ?? (STACKS[0] as (typeof STACKS)[number]))) {
      mkdirSync(dirname(join(site, file.path)), { recursive: true });
      writeFileSync(join(site, file.path), file.content);
    }
    writeFileSync(join(site, "a note.txt"), "hello");
    writeFileSync(join(home, "outside.txt"), "not the site's");
    // The stack's own command, on a port that is free here.
    const [, script = ""] = (stack?.dev ?? "").split(" ");
    const proc = Bun.spawn([process.execPath, script], {
      cwd: site,
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, PORT: "0" },
    });
    try {
      const reader = proc.stdout.getReader();
      const said = new TextDecoder().decode((await reader.read()).value);
      const at = /http:\/\/\S+/.exec(said)?.[0] ?? "";
      const get = async (path: string) => {
        const res = await fetch(`${at}${path}`);
        return { status: res.status, text: await res.text() };
      };
      expect((await get("/")).text).toContain("It runs.");
      expect((await get("/style.css")).status).toBe(200);
      expect(await get("/a%20note.txt")).toEqual({ status: 200, text: "hello" });
      for (const path of ["/nope", "/..%2Foutside.txt", "/%2e%2e%2foutside.txt"]) {
        expect((await get(path)).status, path).toBe(404);
      }
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 30_000);

  test("the project document is one Perch accepts, and names the stack's own port", () => {
    for (const stack of STACKS) {
      const raw = stack.files[".perch/project.json"] ?? "";
      const config = projectConfigSchema.parse(JSON.parse(raw));
      expect(config.preview?.port, stack.id).toBe(stack.port);
      expect(config.preview?.command, stack.id).toBe(stack.dev);
      expect(config.run?.dev, stack.id).toBe(stack.dev);
    }
  });

  test("on another port, everything that names it does: the server, the command, the preview", () => {
    for (const stack of STACKS) {
      const files = new Map(stackFiles(stack, 4100).map((one) => [one.path, one.content]));
      const config = projectConfigSchema.parse(JSON.parse(files.get(".perch/project.json") ?? ""));
      expect(config.preview?.port, stack.id).toBe(4100);
      const all = [...files.values()].join("\n");
      expect(all, stack.id).not.toMatch(new RegExp(`\\b${stack.port}\\b`));
      // Nothing else in them changes, a version that has the number in it least of all.
      expect(all.replaceAll("4100", String(stack.port)), stack.id).toBe(
        Object.values(stack.files).join("\n"),
      );
      // The command says the port, or runs something in the project that does.
      const files4100 = [...files].filter(([, content]) => content.includes("4100"));
      expect(files4100.map(([path]) => path).length, stack.id).toBeGreaterThan(1);
    }
  });
});
