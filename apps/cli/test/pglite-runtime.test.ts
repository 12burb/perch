import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { materialize } from "../src/pglite-runtime.ts";

/** The extension files PGlite reads off the disk, copied out of the binary once (ADR-0060). */
test("a cut-short copy is replaced, and another version's copy is never shared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perch-materialize-"));
  const copies: string[] = [];
  try {
    const one = join(dir, "one.tar.gz");
    const two = join(dir, "two.tar.gz");
    writeFileSync(one, `first ${crypto.randomUUID()}`);
    writeFileSync(two, `second ${crypto.randomUUID()}`);
    const path = await materialize(one, "vector.tar.gz");
    copies.push(dirname(path));
    expect(readFileSync(path)).toEqual(readFileSync(one));

    writeFileSync(path, "fir");
    expect(await materialize(one, "vector.tar.gz")).toBe(path);
    expect(readFileSync(path)).toEqual(readFileSync(one));

    // The same name out of a Perch with a newer PGlite: its own bytes, not the ones already there.
    const other = await materialize(two, "vector.tar.gz");
    copies.push(dirname(other));
    expect(readFileSync(other)).toEqual(readFileSync(two));
  } finally {
    for (const one of [dir, ...copies]) rmSync(one, { recursive: true, force: true });
  }
});
