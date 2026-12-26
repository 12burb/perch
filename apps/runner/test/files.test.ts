import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegularFile, writeRegularFile } from "../src/files.ts";
import { removeTree } from "./helpers/tmp.ts";

/**
 * ADR-0200: the runner reads and writes files, and nothing else a path in a project may turn out to
 * be. That it does not wait on a pipe is what makes this test end at all.
 */

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "perch-files-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTree(dir);
});

const posix = process.platform !== "win32";

describe("a regular file, read and written", () => {
  test("as much as was asked for, and how large it is", () => {
    const path = join(tmp(), "a.txt");
    writeFileSync(path, "0123456789");
    expect(readRegularFile(path, { maxBytes: 4 })).toEqual({
      bytes: Buffer.from("0123"),
      size: 10,
    });
    expect(readRegularFile(path, { maxBytes: 100 }).bytes.toString()).toBe("0123456789");
  });

  test("larger than one read, whole", () => {
    const path = join(tmp(), "big.bin");
    const bytes = Buffer.alloc(700 * 1024, "perch ");
    writeFileSync(path, bytes);
    expect(readRegularFile(path, { maxBytes: 1024 * 1024 }).bytes.equals(bytes)).toBe(true);
  });

  test("written shorter than it was, and made when it was not there", () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.txt"), "a longer text than the next one");
    writeRegularFile(join(dir, "a.txt"), Buffer.from("short"));
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("short");
    writeRegularFile(join(dir, "new.txt"), Buffer.from("new"));
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("new");
  });

  test("a directory is not one", () => {
    const dir = tmp();
    mkdirSync(join(dir, "d"));
    expect(() => readRegularFile(join(dir, "d"), { maxBytes: 10, name: "d" })).toThrow(
      "d is not a file",
    );
    expect(() => writeRegularFile(join(dir, "d"), Buffer.from("x"), "d")).toThrow(
      "d is not a file",
    );
  });

  test.skipIf(!posix)("nor is a pipe, which is refused at once in both directions", () => {
    const pipe = join(tmp(), "pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    expect(() => readRegularFile(pipe, { maxBytes: 10 })).toThrow(/not a file/);
    expect(() => writeRegularFile(pipe, Buffer.from("x"))).toThrow(/not a file/);
    expect(statSync(pipe).isFIFO()).toBe(true);
  });

  test.skipIf(process.platform !== "linux")(
    "nor one that turns out to be outside the directory it had to be in",
    () => {
      const dir = tmp();
      const outside = join(tmp(), "login.json");
      writeFileSync(outside, "{}");
      writeFileSync(join(dir, "own.json"), "{}");
      symlinkSync(outside, join(dir, "link.json"));
      symlinkSync("own.json", join(dir, "alias.json"));
      const read = (name: string) =>
        readRegularFile(join(dir, name), { maxBytes: 10, inside: dir, name }).bytes.toString();
      expect(read("own.json")).toBe("{}");
      expect(read("alias.json")).toBe("{}");
      expect(() => read("link.json")).toThrow(/escapes the project through a link: link.json/);
    },
  );
});
