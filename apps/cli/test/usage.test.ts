import { expect, spyOn, test } from "bun:test";
import { main } from "../src/index.ts";

/** A mistyped option is a usage error: one line and exit 2, not a stack trace. */
test("an option a command does not have is named, with where to look, and exits 2", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const command of ["dev", "demo", "doctor", "backup", "restore", "init", "upgrade"]) {
      error.mockClear();
      expect(await main([command, "--foo"])).toBe(2);
      const said = error.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(said).toContain("--foo");
      expect(said).toContain(`perch ${command} --help`);
      expect(said).not.toContain("at parseArgs");
    }
  } finally {
    error.mockRestore();
  }
});
