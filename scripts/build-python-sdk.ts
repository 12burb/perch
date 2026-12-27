#!/usr/bin/env bun
/**
 * The Python SDK (spec §2, §7.1; ADR-0022): a wheel generated from the committed openapi.json, which the
 * release attaches. Python and the generator are tools of the release, in a virtual environment that
 * goes away again; nothing here depends on them. The wheel is installed into another one and every
 * module in it is loaded, on every push, so a route the generator cannot write is not news on release day.
 *
 *   bun scripts/build-python-sdk.ts --version 1.2.3 [--out dist/python]     (needs python3 ≥ 3.11)
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const GENERATOR = "openapi-python-client==0.30.0";
const BUILDER = "build==1.6.1";

const root = resolve(import.meta.dir, "..");
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { version: { type: "string" }, out: { type: "string" } },
});
if (!values.version) throw new Error("--version is required");
const out = resolve(values.out ?? join(root, "dist", "python"));

function run(cmd: string[]): void {
  const proc = Bun.spawnSync(cmd, { cwd: work, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited with ${proc.exitCode}`);
}

const work = mkdtempSync(join(tmpdir(), "perch-python-sdk-"));
try {
  const tools = join(work, "tools", "bin", "python");
  run(["python3", "-m", "venv", "tools"]);
  run([tools, "-m", "pip", "install", "--quiet", GENERATOR, BUILDER]);
  // The generator reads YAML, which JSON is.
  writeFileSync(
    join(work, "config.yml"),
    JSON.stringify({
      project_name_override: "perch-api-client",
      package_name_override: "perch_api_client",
      package_version_override: values.version,
    }),
  );
  run([
    ...[join(work, "tools", "bin", "openapi-python-client"), "generate"],
    ...["--path", join(root, "packages", "api-client", "openapi.json")],
    ...["--config", "config.yml", "--output-path", "sdk"],
  ]);
  run([tools, "-m", "build", "--wheel", "--outdir", "wheel", "sdk"]);

  const wheel = readdirSync(join(work, "wheel")).find((name) => name.endsWith(".whl"));
  if (!wheel) throw new Error("there is no wheel");
  const theirs = join(work, "theirs", "bin", "python");
  run(["python3", "-m", "venv", "theirs"]);
  run([theirs, "-m", "pip", "install", "--quiet", join("wheel", wheel)]);
  run([
    theirs,
    "-c",
    `import importlib, pkgutil, perch_api_client as sdk
names = [one.name for one in pkgutil.walk_packages(sdk.__path__, "perch_api_client.")]
for name in names: importlib.import_module(name)
sdk.AuthenticatedClient(base_url="http://localhost:3000", token="t")
assert len(names) > 100, names
print(f"{len(names)} modules load")`,
  ]);
  mkdirSync(out, { recursive: true });
  cpSync(join(work, "wheel", wheel), join(out, wheel));
  console.log(`${wheel} in ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
