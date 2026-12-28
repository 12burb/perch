import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { workspaceDirs as runnerWorkspaceDirs, runsOf, testFilesUnder } from "./test-workspaces.ts";

/**
 * Repository invariants from the spec (§0 license split, §1 ground rules, §2 stack).
 * They run as part of `bun run check` so a scaffold-level regression fails CI.
 */

const root = resolve(import.meta.dir, "..");

type PackageJson = {
  name: string;
  license?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: string[];
};

function readPackage(dir: string): PackageJson {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
}

function workspaceDirs(): string[] {
  const rootPkg = readPackage(root);
  const dirs: string[] = [];
  for (const pattern of rootPkg.workspaces ?? []) {
    if (pattern.endsWith("/*")) {
      const base = join(root, pattern.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base)) {
        const dir = join(base, entry);
        if (statSync(dir).isDirectory() && existsSync(join(dir, "package.json"))) dirs.push(dir);
      }
    } else if (existsSync(join(root, pattern, "package.json"))) {
      dirs.push(join(root, pattern));
    }
  }
  return dirs.sort();
}

const MIT_WORKSPACES = new Set([
  "packages/bot-sdk",
  "packages/ui",
  "packages/events",
  "packages/api-client",
  "connectors",
  "templates",
]);

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

describe("repository invariants", () => {
  const dirs = workspaceDirs();

  test("every workspace has a package.json with a name and a typecheck script", () => {
    expect(dirs.length).toBeGreaterThan(0);
    for (const dir of dirs) {
      const pkg = readPackage(dir);
      expect(pkg.name, dir).toMatch(/^@perch\/[a-z0-9-]+$|^perch-[a-z0-9-]+$/);
      expect(pkg.scripts?.typecheck, `${pkg.name} typecheck script`).toBeDefined();
    }
  });

  test("the license split follows ADR-0007: MIT packages carry MIT, everything else AGPL-3.0-only", () => {
    expect(readFileSync(join(root, "LICENSE"), "utf8")).toContain(
      "GNU AFFERO GENERAL PUBLIC LICENSE",
    );
    for (const dir of dirs) {
      const rel = dir.slice(root.length + 1);
      const pkg = readPackage(dir);
      if (rel.startsWith("spikes/")) continue;
      if (MIT_WORKSPACES.has(rel)) {
        expect(pkg.license, rel).toBe("MIT");
        expect(readFileSync(join(dir, "LICENSE"), "utf8"), rel).toContain("MIT License");
      } else {
        expect(pkg.license, rel).toBe("AGPL-3.0-only");
      }
    }
  });

  test("dependencies and peers are pinned to exact versions (spec §1.3) except workspace links", () => {
    for (const dir of [root, ...dirs]) {
      const pkg = readPackage(dir);
      for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
        for (const [name, version] of Object.entries(group ?? {})) {
          if (version.startsWith("workspace:")) continue;
          expect(version, `${pkg.name} → ${name}`).toMatch(EXACT_VERSION);
        }
      }
    }
  });

  test("the toolchain is pinned: packageManager names a Bun version", () => {
    const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      packageManager?: string;
    };
    expect(rootPkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/);
  });

  test("Renovate finds every version it is told to look for, and moves the ones that must be equal together", () => {
    const { customManagers } = JSON.parse(readFileSync(join(root, "renovate.json"), "utf8")) as {
      customManagers: { managerFilePatterns: string[]; matchStrings: string[] }[];
    };
    const inFile = new Map<string, Map<string, string>>();
    for (const { managerFilePatterns, matchStrings } of customManagers) {
      for (const matcher of matchStrings) {
        let found = 0;
        for (const pattern of managerFilePatterns) {
          // `/^deploy/agents\.json$/` is one file.
          const file = pattern.replace(/^\/\^|\$\/$/g, "").replaceAll("\\", "");
          const text = readFileSync(join(root, file), "utf8");
          for (const { groups } of text.matchAll(new RegExp(matcher, "g"))) {
            found += 1;
            const versions = inFile.get(file) ?? new Map<string, string>();
            if (groups?.depName) versions.set(groups.depName, groups.currentValue ?? "");
            inFile.set(file, versions);
          }
        }
        expect(found, matcher).toBeGreaterThan(0);
      }
    }
    // What the runner image ships, and what a machine without the image fetches instead
    // (apps/runner/test/agents.test.ts holds the two in step).
    const image = inFile.get("deploy/agents.json") ?? new Map<string, string>();
    const table = inFile.get("apps/runner/src/acp.ts") ?? new Map<string, string>();
    const shared = [...table].filter(([name]) => image.has(name));
    expect(shared.map(([name]) => name).sort()).toEqual([
      "@agentclientprotocol/claude-agent-acp",
      "@agentclientprotocol/codex-acp",
      "@google/gemini-cli",
    ]);
    for (const [name, version] of shared) expect(image.get(name), name).toBe(version);
  });

  test("every test file is inside a workspace, so `bun run test` runs it (ADR-0168)", () => {
    // The runner keeps the root package.json's order; the invariants sort. Same set either way.
    const walked = runnerWorkspaceDirs(root);
    expect([...walked].sort()).toEqual(dirs);
    const everywhere = testFilesUnder(root);
    expect(everywhere.length).toBeGreaterThan(100);
    const orphans = everywhere.filter((file) => !walked.some((dir) => file.startsWith(`${dir}/`)));
    expect(orphans).toEqual([]);
  });

  test("a workspace with many test files runs in several processes, and each file in one of them", () => {
    const api = join(root, "apps", "api");
    const runs = runsOf(api);
    expect(runs.length).toBeGreaterThan(1);
    expect(Math.max(...runs.map((run) => run.length))).toBeLessThanOrEqual(30);
    expect(runs.flat().map((file) => join(api, file))).toEqual(testFilesUnder(api));
    // Where one process is enough, bun looks for the files itself.
    expect(runsOf(join(root, "packages", "db"))).toEqual([[]]);
  });

  test("the local gate runs what CI runs in the same way, and every variable it names does something", () => {
    const gate = readFileSync(join(root, "scripts", "gate.sh"), "utf8");
    const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
    // In the script itself, and not only in what it says about itself.
    const code = gate.replace(/^#.*$/gm, "");
    for (const [name] of gate.matchAll(/\b(?:PERCH|PLAYWRIGHT|E2E)_[A-Z_]+\b/g)) {
      expect(code, name).toContain(name);
    }
    expect(code).toContain("E2E_SETUP=wizard");
    expect(ci).toContain("E2E_SETUP: wizard");
    expect(code).toContain("PERCH_REQUIRE_BROWSER=1");
    expect(ci).toContain('PERCH_REQUIRE_BROWSER: "1"');
    // `bun run check` parses the workflows; CI runs its parts one by one.
    expect(ci).toContain("- run: bun run workflows\n");
    for (const both of [
      "scripts/docs-site.ts",
      "scripts/build-python-sdk.ts",
      "--require first-agent-pr",
    ]) {
      expect(code, both).toContain(both);
      expect(ci, both).toContain(both);
    }
  });

  test("CI runs the tests that keep a runner's members apart as root, where a skip fails (ADR-0171)", () => {
    const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toMatch(
      /^\s+sudo env .*PERCH_REQUIRE_ROOT=1 bun test apps\/runner\/test\/identity\.test\.ts$/m,
    );
  });

  test("no workspace ships an .env file", () => {
    for (const dir of [root, ...dirs]) {
      expect(existsSync(join(dir, ".env")), `${dir}/.env`).toBe(false);
    }
  });

  test("every ADR says once what its status is", () => {
    // Several changes amend one decision at the same time, and two status lines are how that goes wrong.
    const adrs = readFileSync(join(root, "DECISIONS.md"), "utf8")
      .split(/^(?=## ADR-\d{4}:)/m)
      .slice(1);
    expect(adrs.length).toBeGreaterThan(180);
    const wrong = adrs.flatMap((adr) => {
      const lines = adr.match(/^(?:- )?(?:\*\*)?Status:/gm)?.length ?? 0;
      return lines === 1 ? [] : [`${adr.slice(3, 11)}: ${lines}`];
    });
    expect(wrong).toEqual([]);
  });
});
