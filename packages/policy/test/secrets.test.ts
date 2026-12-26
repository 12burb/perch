import { describe, expect, test } from "bun:test";
import { mask, redact, redactDeep, redactStream, scanDiff, scanText } from "../src/secrets.ts";

/**
 * Task 2.12 (spec §5.7 "secret scanning on every agent diff before commit"): what it catches, what
 * it lets through, and that it never repeats what it found.
 */

/** A diff the way git writes one, so the scanner is read the thing it will really be given. */
function diff(path: string, ...added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,0 +1,2 @@",
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

// Shapes, not secrets: every value here is made up to match a pattern and nothing else.
const PLANTED = `AKIA${"IOSFODNN7QQWERTY"}`;

describe("secret scanning", () => {
  test("a planted key is found, with where it is and nothing more", () => {
    const found = scanDiff(diff("src/config.ts", `const key = "${PLANTED}";`));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ rule: "aws.access_key", path: "src/config.ts", line: 1 });
    // The card shows enough to recognise it and not enough to use it.
    expect(found[0]?.sample).not.toContain(PLANTED);
    expect(found[0]?.sample).toContain("…");
  });

  test("the shapes a provider stamps on its own tokens", () => {
    const cases: [string, string][] = [
      ["github.token", `ghp_${"a1B2c3D4e5".repeat(4)}`],
      ["openai.key", `sk-proj-${"Xy9".repeat(12)}`],
      ["anthropic.key", `sk-ant-${"Q7w".repeat(10)}`],
      ["google.key", `AIza${"B".repeat(35)}`],
      ["slack.token", `xoxb-${"1".repeat(12)}-abcdefg`],
      ["stripe.key", `sk_live_${"9z".repeat(10)}`],
      ["npm.token", `npm_${"k".repeat(36)}`],
      ["private_key", "-----BEGIN RSA PRIVATE KEY-----"],
    ];
    for (const [rule, value] of cases) {
      const found = scanDiff(diff("a.ts", `const v = "${value}"`));
      expect(found.map((one) => one.rule)).toContain(rule);
    }
  });

  test("a name that says secret beside a long value, and a password in a URL", () => {
    expect(scanDiff(diff("a.ts", `const API_KEY = "b7Xq20LmZzQw81PaR4tUvY"`))[0]?.rule).toBe(
      "generic.assignment",
    );
    expect(
      scanDiff(diff(".env", "DATABASE_URL=postgres://perch:h8Zq2LmZzQw81Pa@db:5432/perch"))[0]
        ?.rule,
    ).toBe("connection_string");
  });

  test("what it lets through: a line being taken out, a placeholder, an example file", () => {
    // A removal is not a commit of a secret.
    const removing = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +0,0 @@",
      `-const key = "${PLANTED}";`,
    ].join("\n");
    expect(scanDiff(removing)).toEqual([]);
    expect(scanDiff(diff("a.ts", 'const API_KEY = "your-api-key-goes-here"'))).toEqual([]);
    expect(scanDiff(diff("a.ts", 'const API_KEY = "xxxxxxxxxxxxxxxxxxxxxxxx"'))).toEqual([]);
    expect(scanDiff(diff(".env.example", `AWS_ACCESS_KEY_ID=${PLANTED}`))).toEqual([]);
    expect(scanDiff(diff("src/a.ts", "const greeting = 'hello, world'"))).toEqual([]);
    expect(scanDiff(diff("README.md", "Run `bun test` to see it work"))).toEqual([]);
  });

  test("several files in one diff, each with its own line numbers", () => {
    const both = [
      diff("one.ts", "const ok = 1", `const key = "${PLANTED}"`),
      diff("two.ts", `const other = "ghp_${"z9Y8x7W6v5".repeat(4)}"`),
    ].join("\n");
    const found = scanDiff(both);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ path: "one.ts", line: 2 });
    expect(found[1]).toMatchObject({ path: "two.ts", line: 1 });
  });

  test("a whole file can be read the same way, and masking keeps its shape", () => {
    expect(scanText("a.ts", `const key = "${PLANTED}"`)[0]?.path).toBe("a.ts");
    expect(mask("short")).toBe("sh…");
    expect(mask("abcdefghijklmnop")).toBe("abcd…mnop");
  });
});

describe("redaction", () => {
  const secrets = [
    { key: "DATABASE_URL", value: "postgres://perch:h8Zq2LmZ@db:5432/perch" },
    { key: "SHORT", value: "ab" },
  ];

  test("a value is replaced by its name, wherever it turns up", () => {
    const line = `connecting to ${secrets[0]?.value ?? ""} now`;
    expect(redact(line, secrets)).toBe("connecting to [redacted: DATABASE_URL] now");
    // Too short to be worth hiding: redacting every "ab" would ruin the transcript.
    expect(redact("about", secrets)).toBe("about");
    expect(redact("nothing to hide", secrets)).toBe("nothing to hide");
  });

  test("through whatever shape it is in", () => {
    const event = {
      type: "tool_result",
      output: `env: ${secrets[0]?.value ?? ""}`,
      args: { list: ["ok", secrets[0]?.value ?? ""] },
      cost: 1,
    };
    const clean = redactDeep(event, secrets);
    expect(JSON.stringify(clean)).not.toContain("h8Zq2LmZ");
    expect(clean.args.list[1]).toBe("[redacted: DATABASE_URL]");
    expect(clean.cost).toBe(1);
    // Nothing to hide is the same object's worth of work and no change.
    expect(redactDeep(event, [])).toEqual(event);
  });
});

describe("redaction of text that arrives in pieces", () => {
  const url = "postgres://perch:h8Zq2LmZ@db:5432/perch";
  const secrets = [
    { key: "DATABASE_URL", value: url },
    { key: "DB_PASSWORD", value: "h8Zq2LmZ" },
    { key: "SHORT", value: "ab" },
  ];

  /** Every piece as it is let go of, and what was still held when the text ended. */
  function stream(deltas: string[], list = secrets) {
    const out: string[] = [];
    let held = "";
    for (const delta of deltas) {
      const next = redactStream(held, delta, list);
      out.push(next.text);
      held = next.held;
    }
    return { out, held, whole: out.join("") + redact(held, list) };
  }
  const pieces = (text: string, size: number) =>
    Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
      text.slice(i * size, (i + 1) * size),
    );

  test("however the text is cut, what comes out is what redacting it whole gives", () => {
    const text = `at ${url}, or the password alone: h8Zq2LmZ. And ${url}${url}.`;
    const wanted =
      "at [redacted: DATABASE_URL], or the password alone: [redacted: DB_PASSWORD]. " +
      "And [redacted: DATABASE_URL][redacted: DATABASE_URL].";
    expect(redact(text, secrets)).toBe(wanted);
    for (let size = 1; size <= text.length; size += 1) {
      expect(stream(pieces(text, size)).whole, `${size} at a time`).toBe(wanted);
    }
  });

  test("only what could still begin a value is held, and nothing else waits", () => {
    // Ordinary words go straight through, each in its own piece.
    expect(stream(["The build ", "is green", "."]).out).toEqual(["The build ", "is green", "."]);
    // A tail that begins one is held, and let go of as soon as it turns out to be something else.
    expect(stream(["see post", "man for it"]).out).toEqual(["see ", "postman for it"]);
    // With nothing to hide, nothing is looked at.
    expect(redactStream("", "postgres://", [])).toEqual({ text: "postgres://", held: "" });
  });

  test("a value that begins like another is not let go of too early", () => {
    const pair = [
      { key: "SHORTER", value: "token-abc" },
      { key: "LONGER", value: "token-abc-def" },
    ];
    // Whole already, and it could still be the longer one.
    expect(redactStream("", "x token-abc", pair)).toEqual({ text: "x ", held: "token-abc" });
    expect(stream(["x token-abc", "-def y"], pair).whole).toBe("x [redacted: LONGER] y");
    expect(stream(["x token-abc", "-xyz"], pair).whole).toBe("x [redacted: SHORTER]-xyz");
    expect(stream(["x token-abc"], pair).whole).toBe("x [redacted: SHORTER]");
  });

  test("a value that repeats itself does not hold the text up for ever", () => {
    const { out, held } = stream(pieces("z".repeat(1_000), 3), [{ key: "Z", value: "zzzzzz" }]);
    expect(held.length).toBeLessThan(6);
    expect(out.join("")).not.toContain("z");
  });
});
