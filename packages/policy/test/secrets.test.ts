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

  test("a name that says secret anywhere in it, in quotes or not, is one finding (ADR-0227)", () => {
    const value = "b7Xq20LmZzQw81PaR4tUvYk3Nd";
    const jwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6.eyJyb2xlIjoic2VydmljZV9y.${value}`;
    const lines = [
      `SESSION_SECRET = "${value}"`,
      `STRIPE_API_KEY="${value}"`,
      `const clientSecret = "${value}";`,
      `  DB_PASSWORD: "${value}"`,
      `GITHUB_TOKEN='${value}'`,
      `export VERCEL_TOKEN="${value}"`,
      `  "password": "${value}",`,
      `  "api_key": "${value}"`,
      `API_KEY=${value}`,
      `SESSION_SECRET=${value}`,
      `password: ${value}`,
      `SUPABASE_SERVICE_ROLE_KEY=${jwt}`,
      `const secret: string = "${value}";`,
      `password := "${value}"`,
      `{"token":"your-token","clientSecret":"${value}"}`,
      `SESSION_SECRET=3f2a9c1e-7b4d-4e8f-9a01-c5d6e7f80912`,
      // Letters alone are one too, when they are not words.
      `password = "correcthorsebatterystaple"`,
    ];
    for (const line of lines) {
      const found = scanDiff(diff("config", line));
      expect(
        found.map((one) => one.rule),
        line,
      ).toEqual(["generic.assignment"]);
      expect(JSON.stringify(found)).not.toContain(value);
    }
  });

  test("ordinary lines with such a name in them are not findings", () => {
    const lines = [
      `tokenizer: "bert-base-uncased-tokenizer"`,
      `tokenizer: "claude-3-5-sonnet-20241022"`,
      "password: process.env.DB_PASSWORD",
      "const token = await generateAccessTokenV2ForUser(user);",
      "secretKeyRef: my-app-2-production-credentials",
      "tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token",
      `token_url: "https://login.example.com/oauth2/v2/token"`,
      "maxTokens: 128000,",
      `    "js-tokens": ["js-tokens@4.0.0", "", {}, "sha512-RdJUflcE3cUzKiMqQgsCu06FPu9UdIJO0beYbPhHN4k6apgJtifcoCtT9bcxOpYBtpD2kCM6Sbzg4CausW/PKQ=="],`,
      "password: hashed.with.argon2.and.salted",
      "SESSION_SECRET=",
      `api_key: "your-api-key-goes-in-here-1234"`,
    ];
    for (const line of lines) expect(scanDiff(diff("config", line)), line).toEqual([]);
  });

  test("a key with a password on it is a key, and one provider's token is one finding", () => {
    for (const line of [
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
    ]) {
      expect(scanDiff(diff("id.pem", line)).map((one) => one.rule)).toEqual(["private_key"]);
    }
    const anthropic = `sk-ant-api03-${"Q7w".repeat(14)}`;
    expect(
      scanDiff(diff("a.env", `ANTHROPIC_API_KEY=${anthropic}`)).map((one) => one.rule),
    ).toEqual(["anthropic.key"]);
  });

  test("a long line is read in no time", () => {
    const line = `const a={tokenType:"bearer",n:1};`.repeat(15_000) + "a".repeat(100_000);
    const before = performance.now();
    expect(scanDiff(diff("bundle.js", line))).toEqual([]);
    expect(performance.now() - before).toBeLessThan(5_000);
  });

  test("a line that starts as a header does, and a file whatever it is called", () => {
    const found = scanDiff(diff("src/a.ts", `++ b/${PLANTED}`, `-- ${PLANTED}`, `@@ ${PLANTED}`));
    expect(found.map((one) => [one.path, one.line])).toEqual([
      ["src/a.ts", 1],
      ["src/a.ts", 2],
      ["src/a.ts", 3],
    ]);
    const named = (git: string) =>
      scanDiff(
        `diff --git "a/${git}" "b/${git}"\n--- "a/${git}"\n+++ "b/${git}"\n@@ -0,0 +1 @@\n+${PLANTED}`,
      )[0]?.path;
    expect(named("caf\\303\\251.ts")).toBe("café.ts");
    expect(named('a\\"b\\tc.ts')).toBe('a"b\tc.ts');
    const spaced = scanDiff(
      `diff --git a/x b/y.ts b/x b/y.ts\n--- /dev/null\n+++ b/x b/y.ts\t\n@@ -0,0 +1 @@\n+${PLANTED}`,
    );
    expect(spaced[0]?.path).toBe("x b/y.ts");
  });

  test("a file is left out by its folder's whole name, not by how it ends", () => {
    const scan = (path: string, ...ignorePaths: string[]) =>
      scanDiff(diff(path, `key ${PLANTED}`), ignorePaths.length ? { ignorePaths } : {}).length;
    expect(scan("src/latest.ts", "**/test.ts")).toBe(1);
    expect(scan("test.ts", "**/test.ts")).toBe(0);
    expect(scan("a/b/test.ts", "**/test.ts")).toBe(0);
    expect(scan("src/myfixtures/a.ts")).toBe(1);
    expect(scan("src/fixtures/a.ts")).toBe(0);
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
