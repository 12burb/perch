import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The dev plugins as somebody else's project gets them (spec §5.6): built, packed, installed where
 * there is nothing else, and loaded by Node, which is what runs Vite, Next and webpack there.
 */

const root = resolve(import.meta.dir, "..");
let dir = "";

function run(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const said = proc.stdout.toString();
  expect(proc.exitCode, `${cmd.join(" ")}\n${said}${proc.stderr}`).toBe(0);
  return said;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "perch-inspector-package-"));
  const staged = join(dir, "staged");
  run(["bun", "scripts/build-inspector.ts", "--out", staged, "--version", "9.9.9"], root);
  run(["bun", "pm", "pack", "--destination", dir], staged);
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), '{ "name": "empty", "type": "module" }\n');
  const [packed = ""] = readdirSync(dir).filter((name) => name.endsWith(".tgz"));
  expect(packed).toBe("perch-inspector-9.9.9.tgz");
  run(["bun", "add", `../${packed}`], project);
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the perch-inspector npm package", () => {
  test("is the whole of what a project takes in, with the parser's licence beside it", () => {
    const modules = join(dir, "project", "node_modules");
    expect(readdirSync(modules).filter((name) => !name.startsWith("."))).toEqual([
      "perch-inspector",
    ]);
    const files = readdirSync(join(modules, "perch-inspector"));
    expect(files).toEqual(expect.arrayContaining(["LICENSE", "LICENSE-babel-parser", "README.md"]));
    expect(files.filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))).toEqual([]);
  });

  test("Node loads it, and what it makes of a file says where each element is", () => {
    const project = join(dir, "project");
    writeFileSync(
      join(project, "use.js"),
      `
      import { perchInspector } from "perch-inspector/vite";
      import loader from "perch-inspector/webpack";
      import { withPerchInspector } from "perch-inspector";
      const code = "const box = useRef<HTMLDivElement>(null);\\nexport const A = () => <p>hi</p>;\\n";
      const plugin = perchInspector();
      plugin.configResolved({ root: "/app" });
      const next = withPerchInspector({ poweredByHeader: false });
      const rules = (dev) => next.webpack({}, { dev }).module?.rules?.map((one) => one.use[0].loader);
      console.log(JSON.stringify({
        apply: plugin.apply,
        vite: plugin.transform(code, "/app/src/A.tsx?v=1").code,
        other: plugin.transform(code, "/app/src/a.ts"),
        webpack: loader.call({ resourcePath: "/app/src/A.tsx", rootContext: "/app" }, code),
        next: [next.poweredByHeader, rules(true), rules(false) ?? null],
      }));
      `,
    );
    const tagged =
      "const box = useRef<HTMLDivElement>(null);\n" +
      'export const A = () => <p data-perch-src="src/A.tsx:2:24">hi</p>;\n';
    expect(JSON.parse(run([Bun.which("node") ?? "bun", "use.js"], project))).toEqual({
      apply: "serve",
      vite: tagged,
      other: null,
      webpack: tagged,
      next: [false, ["perch-inspector/webpack"], null],
    });
  }, 30_000);

  test("its types are there, without anybody else's", () => {
    const project = join(dir, "project");
    writeFileSync(
      join(project, "use.ts"),
      `
      import { perchInspector, type VitePluginLike } from "perch-inspector/vite";
      import loader from "perch-inspector/webpack";
      import { withPerchInspector } from "perch-inspector";
      export const plugin: VitePluginLike = perchInspector({ root: "/app" });
      export const text: string = loader.call({ resourcePath: "/a.tsx" }, "");
      export const next: { poweredByHeader: boolean } = withPerchInspector({ poweredByHeader: false });
      // @ts-expect-error there is no such option
      perchInspector({ roots: "/app" });
      `,
    );
    const flags = ["--ignoreConfig", "--noEmit", "--strict", "--module", "nodenext"];
    run(
      ["bun", join(root, "node_modules/typescript/bin/tsc"), ...flags, "--types", "", "use.ts"],
      project,
    );
  }, 60_000);
});
