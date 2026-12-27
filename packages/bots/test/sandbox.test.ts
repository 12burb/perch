import { describe, expect, test } from "bun:test";
import { CODE_BOT_LIMITS, prepare, runCodeBot } from "../src/sandbox.ts";

/**
 * Task 3.2 (spec §5.3, §9.3): a code bot runs in QuickJS with a ceiling and no host. What it may do
 * is what its tools allow; what it may not do is everything else.
 */

const MENTION = { kind: "message" as const, payload: { text: "hello", channel: "c1" } };

describe("a code bot", () => {
  test("answers an event with the tools it was given", async () => {
    const posted: unknown[] = [];
    const run = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          perch.log("heard", event.text);
          await perch.chat_post({ channel: event.channel, text: "noted: " + event.text });
          return { said: true };
        },
      });`,
      event: MENTION,
      tools: {
        chat_post: async (args) => {
          posted.push(args);
          return { ok: true };
        },
      },
    });
    expect(run.error).toBeNull();
    expect(run.returned).toEqual({ said: true });
    expect(posted).toEqual([{ channel: "c1", text: "noted: hello" }]);
    expect(run.logs).toEqual(["heard hello"]);
    expect(run.calls).toEqual([{ name: "chat_post", ok: true }]);
  });

  test("sees no host at all", async () => {
    const run = await runCodeBot({
      code: `export default bot({
        onMessage: () => [
          typeof fetch, typeof process, typeof require, typeof Bun,
          typeof XMLHttpRequest, typeof setTimeout, typeof globalThis.Deno,
        ].join(","),
      });`,
      event: MENTION,
    });
    expect(run.error).toBeNull();
    expect(run.returned).toBe(
      "undefined,undefined,undefined,undefined,undefined,undefined,undefined",
    );
  });

  test("that loops for ever is stopped by its ceiling", async () => {
    const started = Date.now();
    const run = await runCodeBot({
      code: "export default bot({ onMessage: () => { let i = 0; while (true) i += 1; } });",
      event: MENTION,
      limits: { cpuMs: 150 },
    });
    expect(run.error).toMatch(/interrupt/i);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("that loops after a tool answers is stopped too", async () => {
    const run = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          await perch.chat_post({ text: "one" });
          let i = 0;
          while (true) i += 1;
        },
      });`,
      event: MENTION,
      tools: { chat_post: async () => ({ ok: true }) },
      limits: { cpuMs: 150, wallMs: 4_000 },
    });
    expect(run.error).not.toBeNull();
    expect(run.calls).toEqual([{ name: "chat_post", ok: true }]);
  });

  test("that asks for more than it may have is refused, and the run says so", async () => {
    const run = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          try {
            await perch.chat_post({ text: "hi" });
            return "posted";
          } catch (error) {
            return "refused: " + error.message;
          }
        },
      });`,
      event: MENTION,
      tools: {},
    });
    // The tool is not on the bot's list, so it is not on `perch` either.
    expect(String(run.returned)).toContain("refused");
  });

  test("cannot call its tools for ever either", async () => {
    const run = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          for (let i = 0; i < 100; i += 1) await perch.chat_post({ text: String(i) });
          return "done";
        },
      });`,
      event: MENTION,
      tools: { chat_post: async () => ({ ok: true }) },
      limits: { toolCalls: 5 },
    });
    expect(run.error).not.toBeNull();
    expect(run.calls.filter((one) => one.ok)).toHaveLength(5);
  });

  test("counts its tool calls as it makes them, so a loop that never awaits is still capped", async () => {
    let invoked = 0;
    const run = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          const all = [];
          for (let i = 0; i < 500; i += 1) all.push(perch.chat_post({ text: String(i) }).catch(() => "refused"));
          return (await Promise.all(all)).filter((one) => one === "refused").length;
        },
      });`,
      event: MENTION,
      tools: {
        chat_post: async () => {
          invoked += 1;
          return { ok: true };
        },
      },
      limits: { toolCalls: 32 },
    });
    expect(invoked).toBe(32);
    expect(run.returned).toBe(468);
    expect(run.calls.filter((one) => one.ok)).toHaveLength(32);
  });

  test("whose tool answers after the run has ended leaves the process alone", async () => {
    const unhandled: unknown[] = [];
    const onRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    let aborted = false;
    try {
      const run = await runCodeBot({
        code: `export default bot({
          async onMessage(event, perch) {
            await perch.wait_for_replies({ handles: ["x"] });
            return "too late";
          },
        });`,
        event: MENTION,
        tools: {
          wait_for_replies: (_args, options) =>
            new Promise((resolve) => {
              options?.signal.addEventListener("abort", () => {
                aborted = true;
              });
              // Answers regardless of the signal, as a tool that ignores it would.
              setTimeout(() => resolve({ replies: [] }), 250);
            }),
        },
        limits: { wallMs: 80 },
      });
      expect(run.error).toBe("the run took longer than it is allowed to");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(unhandled).toEqual([]);
      // The tool was told the run had ended, and the sandbox is still good for the next bot.
      expect(aborted).toBe(true);
      const next = await runCodeBot({
        code: "export default bot({ onMessage: () => 'ok' });",
        event: MENTION,
      });
      expect(next.returned).toBe("ok");
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("with no handler for the event does nothing, quietly", async () => {
    const run = await runCodeBot({
      code: "export default bot({ onSchedule: () => 'tick' });",
      event: MENTION,
    });
    expect(run.error).toBeNull();
    expect(run.returned).toBeNull();
  });

  test("that throws is a failed run, not a failed api", async () => {
    const run = await runCodeBot({
      code: "export default bot({ onMessage: () => { throw new Error('I refuse'); } });",
      event: MENTION,
    });
    expect(run.error).toContain("I refuse");
  });

  test("that will not parse says so before anything runs", async () => {
    const run = await runCodeBot({ code: "export default bot({", event: MENTION });
    expect(run.error).not.toBeNull();
  });
});

describe("what a code bot may put into the api", () => {
  const kept = (run: { logs: string[] }) => run.logs.reduce((sum, line) => sum + line.length, 0);

  test("its log and its answer are cut in the sandbox, however long they were made", async () => {
    const run = await runCodeBot({
      code: `export default bot({
        onMessage(event, perch) {
          const long = "x".repeat(4_000_000);
          for (let i = 0; i < 50; i += 1) perch.log("line", i, long);
          return long;
        },
      });`,
      event: MENTION,
      limits: { cpuMs: 5_000 },
    });
    expect(run.error).toBeNull();
    expect(run.logs[0]).toStartWith("line 0 xxx");
    expect(run.logs[0]).toEndWith("(cut short)");
    expect(kept(run)).toBeLessThanOrEqual(CODE_BOT_LIMITS.logText);
    const said = String(run.returned);
    expect(said).toEndWith("(cut short)");
    expect(said.length).toBeLessThan(CODE_BOT_LIMITS.returned + 50);
  });

  test("a bot that takes the clipping apart is still cut", async () => {
    const run = await runCodeBot({
      code: `String.prototype.slice = function () { return this.repeat(4); };
        JSON.stringify = () => "x".repeat(4_000_000);
        Function.prototype.call = () => "x".repeat(4_000_000);
        export default bot({
          onMessage() {
            for (let i = 0; i < 50; i += 1) __log("y".repeat(3_000_000));
            return "z".repeat(4_000_000);
          },
        });`,
      event: MENTION,
      limits: { cpuMs: 5_000 },
    });
    expect(kept(run)).toBeLessThanOrEqual(CODE_BOT_LIMITS.logText);
    expect(String(run.returned)).toMatch(/^z+\n… \(cut short\)$/);
    expect(String(run.returned).length).toBeLessThan(CODE_BOT_LIMITS.returned + 50);
  });

  test("and so is one that hands over something else that turns into a long string", async () => {
    const run = await runCodeBot({
      code: `const long = { toString: () => "x".repeat(4_000_000) };
        export default bot({
          async onMessage() {
            __log(long);
            __log(["y".repeat(4_000_000)]);
            const why = [];
            for (const call of [() => __call(long, "{}"), () => __call("chat_post", long)]) {
              why.push(await call().catch((error) => error.message));
            }
            throw { message: why.map((one) => one.length) };
          },
        });`,
      event: MENTION,
      tools: { chat_post: async () => "posted" },
    });
    expect(run.logs).toHaveLength(2);
    expect(kept(run)).toBeLessThanOrEqual(2 * CODE_BOT_LIMITS.line);
    expect(run.calls.map((one) => one.name.length < 100)).toEqual([true, true]);
    expect(run.error).toBe("86,28");
  });

  test("something that is not words comes back whole or not at all", async () => {
    const back = async (value: string) =>
      (
        await runCodeBot({
          code: `export default bot({ onMessage: () => (${value}) });`,
          event: MENTION,
        })
      ).returned;
    expect(await back("({ said: true, at: [1, 'two', null] })")).toEqual({
      said: true,
      at: [1, "two", null],
    });
    expect(await back("Array.from({ length: 100_000 }, (_, i) => i)")).toBeNull();
    expect(await back("undefined")).toBeNull();
  });

  test("nor is why it failed, or what it hands a tool, without an end", async () => {
    const thrown = await runCodeBot({
      code: `export default bot({ onMessage: () => { throw new Error("no ".repeat(1_000_000)); } });`,
      event: MENTION,
    });
    expect(thrown.error).toStartWith("no no ");
    expect(thrown.error?.length).toBeLessThan(2_100);
    let asked = 0;
    const heavy = await runCodeBot({
      code: `export default bot({
        async onMessage(event, perch) {
          return await perch.chat_post({ text: "x".repeat(2_000_000) }).catch((error) => error.message);
        },
      });`,
      event: MENTION,
      tools: {
        chat_post: async () => {
          asked += 1;
          return "posted";
        },
      },
    });
    expect(asked).toBe(0);
    expect(heavy.returned).toBe("those arguments are too long");
  });
});

describe("preparing a code bot", () => {
  test("turns the spec's `export default` into something QuickJS can run", () => {
    expect(prepare("export default bot({});")).toBe("globalThis.__bot = bot({});");
    expect(prepare("bot({});")).toBe("bot({});");
  });

  test("refuses an import rather than pretending it worked", () => {
    expect(() => prepare("import { x } from 'y';\nexport default bot({});")).toThrow(/import/);
  });

  test("has a default ceiling that matches the spike", () => {
    expect(CODE_BOT_LIMITS.cpuMs).toBe(200);
  });
});
