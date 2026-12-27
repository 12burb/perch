/**
 * Stages the `perch-inspector` npm package from `packages/inspector` (spec §5.6; ADR-0217): the dev
 * plugins that say where an element was written, as built JavaScript with types. The parser they use is
 * bundled, so a project that installs this installs one package.
 *
 *   bun scripts/build-inspector.ts [--out dist/inspector] [--version 1.2.3]
 *
 * Nothing publishes it. The name is unscoped, like `perch-bot-sdk`'s, and for the same reason.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { NPM_NAME } from "../packages/inspector/src/plugins.ts";

const root = resolve(import.meta.dir, "..");
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { out: { type: "string" }, version: { type: "string" } },
  strict: true,
});

const pkgDir = join(root, "packages", "inspector");
const out = resolve(values.out ?? join(root, "dist", "inspector"));
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  version?: string;
};
const version = values.version ?? rootPkg.version ?? "0.0.0";
const entries = ["plugins.ts", "webpack-loader.ts"].map((name) => join(pkgDir, "src", name));

function run(cmd: string[]): void {
  const proc = Bun.spawnSync(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited with ${proc.exitCode}`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Both entries share the parser, so it is split off rather than there twice.
run(["bun", "build", "--target=node", "--format=esm", "--splitting", ...entries, "--outdir", out]);

run([
  "bunx",
  "tsc",
  // The package's own tsconfig checks it; this only writes down what it found.
  "--ignoreConfig",
  "--emitDeclarationOnly",
  "--declaration",
  "--module",
  "esnext",
  "--moduleResolution",
  "bundler",
  "--allowImportingTsExtensions",
  "--rewriteRelativeImportExtensions",
  "--target",
  "es2023",
  "--strict",
  "--skipLibCheck",
  "--types",
  "bun",
  "--outDir",
  out,
  ...entries,
]);

const entry = (name: string) => ({ types: `./${name}.d.ts`, default: `./${name}.js` });
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: NPM_NAME,
      version,
      description:
        "Says where each JSX element was written, for Perch's inspector. Development only.",
      license: "AGPL-3.0-only",
      repository: {
        type: "git",
        url: "https://github.com/12burb/perch.git",
        directory: "packages/inspector",
      },
      homepage: "https://github.com/12burb/perch/blob/main/docs/inspector.md",
      keywords: ["perch", "vite-plugin", "nextjs", "webpack-loader", "jsx", "inspector"],
      type: "module",
      main: "./plugins.js",
      types: "./plugins.d.ts",
      exports: {
        ".": entry("plugins"),
        "./vite": entry("plugins"),
        "./webpack": entry("webpack-loader"),
      },
      sideEffects: false,
      files: ["*.js", "*.d.ts", "README.md", "LICENSE", "LICENSE-babel-parser"],
    },
    null,
    2,
  )}\n`,
);
cpSync(join(pkgDir, "README.md"), join(out, "README.md"));
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
// The parser is inside, and its licence asks to come along.
const parser = dirname(Bun.resolveSync("@babel/parser/package.json", pkgDir));
cpSync(join(parser, "LICENSE"), join(out, "LICENSE-babel-parser"));

for (const file of ["plugins.js", "plugins.d.ts", "webpack-loader.js", "webpack-loader.d.ts"]) {
  if (!existsSync(join(out, file))) throw new Error(`${file} is missing from ${out}`);
}
console.log(`${NPM_NAME}@${version} staged in ${out}`);
