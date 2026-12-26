import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unreadDotenv } from "../src/dotenv.ts";

/**
 * What `perch` says about a `.env` it does not read (ADR-0200). That the binary says it, and a
 * program running from source does not, is in build.test.ts.
 */
describe("a .env the binary does not read", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "perch-dotenv-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const said = (text: string, env: Record<string, string> = {}, platform = "linux") => {
    writeFileSync(join(dir, ".env"), text);
    return unreadDotenv({ dir, env, platform });
  };

  test("names Perch's own settings in it, never a value, and how to load them", () => {
    const notice = said(
      "# mine\nPORT=4000\nexport PERCH_DATA_DIR=/srv/perch\n  PERCH_MASTER_KEY = 'c2VjcmV0'\n",
    );
    expect(notice).toContain("PERCH_DATA_DIR, PERCH_MASTER_KEY");
    expect(notice).toContain("set -a; . ./.env; set +a");
    expect(notice).not.toContain("/srv/perch");
    expect(notice).not.toContain("c2VjcmV0");
    expect(notice).not.toContain("\n");
    // The command is a shell's, and Windows has another.
    expect(said("PERCH_DATA_DIR=x", {}, "win32")).not.toContain("set -a");
  });

  test("says nothing about a project's own .env, or about settings that are loaded", () => {
    expect(said("DATABASE_URL=postgres://x\nPORT=3000\n# PERCH_DATA_DIR=/old\n")).toBeNull();
    // As it is once somebody did what the notice says.
    expect(said("PERCH_DATA_DIR=/srv", { PERCH_DATA_DIR: "/srv" })).toBeNull();
    expect(said("PERCH_PUBLIC_URL=http://x", { PERCH_PUBLIC_URL: "" })).toBeNull();
    expect(said("PERCH_A=1\nPERCH_B=1", { PERCH_A: "1" })).toContain("sets PERCH_B.");
  });

  test("a folder without one, or with something else by that name, is nothing to say or wait for", () => {
    const at = { dir, env: {}, platform: "linux" };
    expect(unreadDotenv(at)).toBeNull();
    mkdirSync(join(dir, ".env"));
    expect(unreadDotenv(at)).toBeNull();
    rmSync(join(dir, ".env"), { recursive: true });
    expect(said(`PERCH_DATA_DIR=x\n${"#".repeat(300_000)}`)).toBeNull();
    if (process.platform === "win32") return;
    // A repository can hold a link, and this one never ends.
    rmSync(join(dir, ".env"));
    symlinkSync("/dev/zero", join(dir, ".env"));
    expect(unreadDotenv(at)).toBeNull();
  });
});
