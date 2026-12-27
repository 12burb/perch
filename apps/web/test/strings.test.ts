import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Ground rule: every user-facing string goes through `t("key")` (AGENTS.md §5), so a locale can
 * replace it. A placeholder or an ARIA label written as a literal is one nobody can translate and
 * nothing counts; this walk fails on the first one (ADR-0167).
 */

const root = resolve(import.meta.dir, "..", "..", "..");
const ROOTS = ["apps/web/src", "packages/ui/src"];
// A `${…}` inside quotes is a selector in a template string, not a label.
const LITERAL = /\b(?:placeholder|aria-label)="(?!\$\{)[^"]*"/g;

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...tsxFiles(path));
    // A demo is a component test's fixture, not a screen.
    else if (entry.endsWith(".tsx") && !entry.endsWith(".demo.tsx")) out.push(path);
  }
  return out;
}

describe("user-facing strings", () => {
  test("no placeholder or aria-label is a literal: each goes through t()", () => {
    const offenders: string[] = [];
    for (const dir of ROOTS) {
      for (const path of tsxFiles(join(root, dir))) {
        const source = readFileSync(path, "utf8");
        for (const match of source.matchAll(LITERAL)) {
          const line = source.slice(0, match.index).split("\n").length;
          offenders.push(`${relative(root, path)}:${line} ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * A fragment's strings arrive with the module that imports it (ADR-0085). A module that says one
   * and reaches no such import shows the key itself, unless some other screen was opened before.
   */
  test("a module that says a fragment's string has the fragment among what it imports", () => {
    const i18n = join(root, "packages/ui/src/i18n");
    const fragmentOf = new Map<string, string>();
    for (const file of readdirSync(i18n)) {
      const name = /^en\.([a-z]+)\.json$/.exec(file)?.[1];
      if (!name) continue;
      for (const key of Object.keys(JSON.parse(readFileSync(join(i18n, file), "utf8")))) {
        fragmentOf.set(key, name);
      }
    }
    const web = join(root, "apps/web/src");
    const reached = (path: string, seen: Set<string>): Set<string> => {
      if (seen.has(path)) return seen;
      seen.add(path);
      const source = readFileSync(path, "utf8");
      for (const [, from = ""] of source.matchAll(/^(?:import|export)[^;]*?"([^"]+)";/gm)) {
        if (from.startsWith("@perch/ui/i18n/")) seen.add(from.slice("@perch/ui/i18n/".length));
        else if (/^\.{1,2}\/.*\.tsx?$/.test(from)) reached(resolve(dirname(path), from), seen);
      }
      return seen;
    };
    const offenders: string[] = [];
    for (const path of tsxFiles(web)) {
      const source = readFileSync(path, "utf8");
      const has = reached(path, new Set());
      for (const [, key = ""] of source.matchAll(/\bt\(\s*"([^"]+)"/g)) {
        const fragment = fragmentOf.get(key);
        if (fragment && !has.has(fragment)) offenders.push(`${relative(web, path)}: ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

test("text that scrolls in its place is in a keyboard's reach: it is a ScrollText", () => {
  const offenders: string[] = [];
  for (const dir of ROOTS) {
    for (const path of tsxFiles(join(root, dir))) {
      if (path.endsWith("scroll-text.tsx")) continue;
      for (const [tag] of readFileSync(path, "utf8").matchAll(/<pre\b[^>]*\boverflow-[^>]*>/g)) {
        offenders.push(`${relative(root, path)} ${tag}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
