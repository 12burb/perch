import { describe, expect, test } from "bun:test";
import { unifiedDiff } from "../src/diff.ts";

describe("unifiedDiff (task 1.9)", () => {
  test("a new file, a change in the middle, and no change", () => {
    const added = unifiedDiff("notes.txt", null, "hello\nworld\n");
    expect(added.additions).toBe(2);
    expect(added.deletions).toBe(0);
    expect(added.patch).toBe("--- /dev/null\n+++ b/notes.txt\n@@ -1,0 +1,2 @@\n+hello\n+world\n");

    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = ["a", "b", "c", "d", "E", "f", "g", "h", "i", "j"].join("\n");
    const changed = unifiedDiff("x.txt", before, after);
    expect(changed.additions).toBe(1);
    expect(changed.deletions).toBe(1);
    expect(changed.patch).toBe(
      "--- a/x.txt\n+++ b/x.txt\n@@ -2,7 +2,7 @@\n b\n c\n d\n-e\n+E\n f\n g\n h\n",
    );

    const same = unifiedDiff("y.txt", "one\n", "one\n");
    expect(same).toEqual({ patch: "", additions: 0, deletions: 0 });
  });

  test("two far-apart changes become two hunks", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const after = [...lines];
    after[2] = "changed 2";
    after[27] = "changed 27";
    const diff = unifiedDiff("z.txt", lines.join("\n"), after.join("\n"));
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    const hunks = diff.patch.split("\n").filter((l) => l.startsWith("@@"));
    expect(hunks).toEqual(["@@ -1,6 +1,6 @@", "@@ -25,6 +25,6 @@"]);
  });

  test("one change in a file of 50,000 lines costs neither time nor memory", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `    "package-${i}": "1.0.${i}",`);
    const after = [...lines];
    after[25_000] = `    "package-25000": "2.0.0",`;
    const rss = process.memoryUsage().rss;
    const started = performance.now();
    const diff = unifiedDiff("package-lock.json", lines.join("\n"), after.join("\n"));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(process.memoryUsage().rss - rss).toBeLessThan(200 * 1024 * 1024);
    expect(diff).toMatchObject({ additions: 1, deletions: 1 });
    expect(diff.patch.split("\n").slice(2)).toEqual([
      "@@ -24998,7 +24998,7 @@",
      ...[24_997, 24_998, 24_999].map((i) => ` ${lines[i]}`),
      `-${lines[25_000]}`,
      `+${after[25_000]}`,
      ...[25_001, 25_002, 25_003].map((i) => ` ${lines[i]}`),
      "",
    ]);
  });

  test("two large texts that share little are one block out and one block in", () => {
    const before = Array.from({ length: 20_000 }, (_, i) => `old ${i}`);
    const after = Array.from({ length: 20_000 }, (_, i) => `new ${i}`);
    before.unshift("first");
    after.unshift("first");
    const started = performance.now();
    const diff = unifiedDiff("dump.txt", before.join("\n"), after.join("\n"));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(diff).toMatchObject({ additions: 20_000, deletions: 20_000 });
    expect(diff.patch).toStartWith(
      "--- a/dump.txt\n+++ b/dump.txt\n@@ -1,20001 +1,20001 @@\n first\n-old 0\n",
    );
  });
});
