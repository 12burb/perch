import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { compile } from "tailwindcss";

/**
 * A class that names a colour the theme does not have draws nothing, and says nothing about it: a row
 * has no hover, a bar no track. Every colour a component names is compiled against the tokens.
 */

const root = resolve(import.meta.dir, "..", "..", "..");
const ROOTS = ["apps/web/src", "packages/ui/src"];
/** The utilities that take a colour. What they take besides (`text-sm`) draws something as well. */
const COLOUR =
  /(?<![\w-])(?:[\w[\]()&:>~*+=.,-]+:)?((?:bg|text|border|ring|outline|divide|fill|stroke|accent|caret|decoration)-[a-z][a-z0-9-]*)(?![\w-])/g;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) ? [path] : [];
  });
}

describe("colours", () => {
  test("every background a component names is one the theme has", async () => {
    const used = new Map<string, string>();
    for (const dir of ROOTS) {
      for (const path of sources(join(root, dir))) {
        // Only what is in quotes can be a class; a comment can say anything.
        for (const [text] of readFileSync(path, "utf8").matchAll(/"[^"\n]*"|`[^`]*`/g)) {
          for (const match of text.matchAll(COLOUR)) {
            if (match[1]) used.set(match[1], relative(root, path));
          }
        }
      }
    }
    expect(used.has("bg-surface")).toBe(true);

    const styles = join(root, "packages/ui/src/styles.css");
    const compiler = await compile(readFileSync(styles, "utf8"), {
      base: dirname(styles),
      loadStylesheet: async (id, base) => {
        const path = createRequire(join(base, "from.js")).resolve(
          id === "tailwindcss" ? "tailwindcss/index.css" : id,
        );
        return { path, base: dirname(path), content: readFileSync(path, "utf8") };
      },
    });
    const css = compiler.build([...used.keys()]);
    const missing = [...used].filter(([name]) => !css.includes(`.${name} {`));
    expect(missing).toEqual([]);
  });
});
