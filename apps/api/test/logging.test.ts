import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { complete, modelFor, streamCompletion } from "@perch/gateway";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import type { AppEnv } from "../src/context.ts";
import { createLogger, isSecretKey, requestLogger, scrubSecrets } from "../src/logging.ts";

/**
 * Spec §1.6 and §9.1: no token, key or password reaches a log line; secrets are redacted by key
 * name. These write through createLogger into a captured stream, so what is asserted is the line
 * an operator's log pipeline would receive.
 */

function capture(): { stream: Writable; lines: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return { stream, lines: () => chunks.join("") };
}

const SECRETS = [
  "top-token",
  "authz-header",
  "access-deep",
  "nested-auth",
  "nested-cookie",
  "deeper-token",
  "camel-access",
  "camel-refresh",
  "runner-token",
  "client-secret",
  "api-key-value",
  "err-config-auth",
  "child-binding-token",
  "array-token",
];

describe("createLogger redacts secrets by key name at any depth (§1.6)", () => {
  test("nested, camelCase, upper-case and error-carried secrets never reach the line", () => {
    const out = capture();
    const log = createLogger({ level: "info", destination: out.stream });
    const err = Object.assign(new Error("upstream said no"), {
      config: { headers: { authorization: "err-config-auth" } },
    });
    log.child({ sessionToken: "child-binding-token" }).info(
      {
        token: "top-token",
        authorization: "authz-header",
        connection: { tokens: { access_token: "access-deep" } },
        headers: { authorization: "nested-auth", cookie: "nested-cookie" },
        nested: { deeper: { still: { token: "deeper-token" } } },
        accessToken: "camel-access",
        refreshToken: "camel-refresh",
        PERCH_RUNNER_TOKEN: "runner-token",
        clientSecret: "client-secret",
        apiKey: "api-key-value",
        list: [{ token: "array-token" }],
        err,
        kept: "visible-value",
        usage: { input_tokens: 12 },
      },
      "a line",
    );
    const line = out.lines();
    for (const secret of SECRETS) expect(line).not.toContain(secret);
    expect(line).toContain("[redacted]");
    // What is not a secret stays readable, errors included.
    expect(line).toContain("visible-value");
    expect(line).toContain("upstream said no");
    expect(JSON.parse(line).usage).toEqual({ input_tokens: 12 });
  });

  test("the key rule: listed names and anything ending in token, secret, key or password", () => {
    for (const key of ["token", "Authorization", "set-cookie", "accessToken", "x_api_key"]) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of ["clientSecret", "PERCH_MASTER_KEY", "newPassword", "ciphertext"]) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of ["input_tokens", "tokenCount", "email", "workspace_id", "path"]) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  test("scrubbing survives cycles and leaves the input untouched", () => {
    const loop: Record<string, unknown> = { token: "t", name: "n" };
    loop.self = loop;
    const scrubbed = scrubSecrets(loop) as Record<string, unknown>;
    expect(scrubbed.token).toBe("[redacted]");
    expect(scrubbed.name).toBe("n");
    expect(loop.token).toBe("t");
  });

  test("pretty output is available where the api is installed, and never throws at boot", () => {
    const out = capture();
    const log = createLogger({ level: "info", pretty: true, destination: out.stream });
    log.info({ token: "pretty-token" }, "pretty line");
    expect(out.lines()).toContain("pretty line");
    expect(out.lines()).not.toContain("pretty-token");
  });
});

describe("a model call that failed says what went wrong, and not what was asked", () => {
  const PROMPT = "the salaries are in the attached sheet";
  const refused = () => {
    throw new Error("unused");
  };

  /** A provider that answers a call with a 400 of its own, quoting what it was sent. */
  async function failed(run: (model: ReturnType<typeof modelFor>) => Promise<unknown>) {
    const model = modelFor({
      provider: "custom",
      modelId: "stub-1",
      baseUrl: "https://models.example.com/v1",
      apiKey: "sk-in-the-header",
      fetch: async (_url, init) =>
        Response.json(
          { error: { message: "that did not parse", type: "invalid", input: String(init?.body) } },
          { status: 400 },
        ),
    });
    return await run(model).then(refused, (error: unknown) => error);
  }

  test("neither the prompt nor what the provider quoted of it reaches the line", async () => {
    const messages = [{ role: "user" as const, content: PROMPT }];
    const printed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const whole = await failed((model) => complete({ model, messages }));
      const live = await failed(async (model) => {
        for await (const _ of streamCompletion({ model, messages }).textStream) refused();
      });
      for (const error of [
        whole,
        live,
        // As it arrives when it was tried again, and when somebody put it inside another.
        Object.assign(new Error("Failed after 3 attempts"), { errors: [whole], lastError: live }),
        new Error("the run failed", { cause: whole }),
      ]) {
        const out = capture();
        const log = createLogger({ level: "info", destination: out.stream });
        log.warn({ err: error, model: "stub-1" }, "a model in the chain would not answer");
        log.warn({ failure: { of: error } }, "and one that is not called err");
        expect(out.lines()).not.toContain(PROMPT);
        expect(out.lines()).not.toContain("sk-in-the-header");
        expect(out.lines()).toContain("that did not parse");
      }
      // Nor is it printed beside the log, where nothing is redacted.
      expect(printed).not.toHaveBeenCalled();
    } finally {
      printed.mockRestore();
    }
  });

  test("an answer that could not be read is not in the line that says so", async () => {
    const ANSWER = "robin earns more than wren";
    const messages = [{ role: "user" as const, content: PROMPT }];
    /** A provider whose answer is not the shape it should be, or is cut off in the middle. */
    const garbled = (body: string, type: string) =>
      modelFor({
        provider: "custom",
        modelId: "stub-1",
        baseUrl: "https://models.example.com/v1",
        fetch: async () => new Response(body, { headers: { "content-type": type } }),
      });
    const read = async (model: ReturnType<typeof modelFor>) => {
      for await (const _ of streamCompletion({ model, messages }).textStream) refused();
    };
    const failures = await Promise.all(
      [
        complete({ model: garbled(`{"choices": "${ANSWER}"}`, "application/json"), messages }),
        complete({ model: garbled(`{"choices": ["${ANSWER}"`, "application/json"), messages }),
        read(garbled(`data: {"choices": "${ANSWER}"}\n\n`, "text/event-stream")),
        read(garbled(`data: {"choices": ["${ANSWER}"\n\n`, "text/event-stream")),
      ].map((one) => (one as Promise<unknown>).then(refused, (error: unknown) => error)),
    );
    for (const error of failures) {
      const out = capture();
      const log = createLogger({ level: "info", destination: out.stream });
      log.warn({ err: error }, "a streamed completion failed");
      log.warn({ failure: { of: new Error("the run failed", { cause: error }) } }, "and wrapped");
      expect(out.lines()).not.toContain(ANSWER);
      expect(out.lines()).not.toContain(PROMPT);
      // What was wrong with it is still said.
      expect(out.lines()).toMatch(/JSON parsing failed|Type validation failed/);
    }
  });

  test("the status and the address stay, which is what somebody looking needs", async () => {
    const messages = [{ role: "user" as const, content: PROMPT }];
    const out = capture();
    const error = await failed((model) => complete({ model, messages }));
    createLogger({ level: "info", destination: out.stream }).warn({ err: error }, "no");
    expect(JSON.parse(out.lines()).err).toMatchObject({
      statusCode: 400,
      url: "https://models.example.com/v1/chat/completions",
    });
  });
});

describe("the request line never carries a token from the path (A-co-21)", () => {
  test("the route pattern is logged, not the concrete path", async () => {
    const out = capture();
    const log = createLogger({ level: "info", destination: out.stream });
    const app = new Hono<AppEnv>();
    app.use("*", requestLogger(log));
    app.get("/api/invites/:token", (c) => c.text("ok"));
    app.get("/api/runner/stream/:token", (c) => c.text("ok"));
    app.get("/api/auth/*", (c) => c.text("ok"));
    await app.request("/api/invites/inv_path-secret-1");
    await app.request("/api/runner/stream/stream-secret-2");
    await app.request("/api/auth/reset-password/reset-secret-3?callbackURL=%2F");
    await app.request("/api/nowhere/unmatched-secret-4");
    const lines = out.lines();
    for (const secret of [
      "path-secret-1",
      "stream-secret-2",
      "reset-secret-3",
      "unmatched-secret-4",
    ]) {
      expect(lines).not.toContain(secret);
    }
    expect(lines).toContain("/api/invites/:token");
    expect(lines).toContain("/api/runner/stream/:token");
  });
});

describe("a query that failed says which, and not what it was asked about", () => {
  const TOKEN = "reset-password:Zk3vYb0uTheResetToken";
  const TEXT = "the salary list,\n    at the usual place";

  function lineOf(write: (log: ReturnType<typeof createLogger>) => void): string {
    const out = capture();
    write(createLogger({ level: "info", destination: out.stream }));
    return out.lines();
  }

  /** As drizzle throws it, with the driver's own error inside, which quotes the row. */
  function failedQuery(): DrizzleQueryError {
    const driver = Object.assign(new Error('null value in column "blocks"'), {
      code: "23502",
      severity: "ERROR",
      detail: `Failing row contains (${TOKEN}, ${TEXT}).`,
      params: [TOKEN, TEXT, 1],
    });
    return new DrizzleQueryError(
      'select * from "auth_verification" where "identifier" = $1',
      [TOKEN, TEXT, 1],
      driver,
    );
  }

  test("its parameters are in no line, however the error gets there", () => {
    const error = failedQuery();
    const writers: Array<(log: ReturnType<typeof createLogger>) => void> = [
      (log) => log.error({ err: error }, "unhandled error"),
      (log) => log.error(error),
      (log) => log.error({ err: error }),
      (log) => log.error({ err: error.cause }, "the driver's own"),
      (log) => log.error({ better_auth: [error, error.message, error.stack] }, "in a list"),
      (log) => log.error(`[better-auth] ${error.message}`),
      (log) => log.error({ err: new Error(`could not sign in: ${error.message}`) }, "quoted"),
      (log) => log.error({ err: new Error("could not sign in", { cause: error }) }, "wrapped"),
      (log) => log.child({ why: error.message }).error("bound"),
    ];
    for (const write of writers) {
      const line = lineOf(write);
      expect(line).not.toContain("TheResetToken");
      expect(line).not.toContain("salary");
      expect(line).not.toContain("usual place");
    }
  });

  test("and what an operator needs is still there: the statement, the reason and the stack", () => {
    const line = JSON.parse(lineOf((log) => log.error({ err: failedQuery() }, "unhandled error")));
    expect(line.err.message).toContain('from "auth_verification" where');
    expect(line.err.message).toContain('null value in column "blocks"');
    expect(line.err.stack).toContain("logging.test.ts");
    expect(line.msg).toBe("unhandled error");
  });

  test("no route or service keeps or answers with an error's own message", () => {
    // `errorText` is that message without the values; what a project, a race, a queue's entry or a
    // session says went wrong is read by everybody who can see it.
    const root = join(import.meta.dir, "..", "src");
    const raw = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .filter((name) => /\.message : String\(/.test(readFileSync(join(root, name), "utf8")));
    expect(raw).toEqual([]);
  });
});
