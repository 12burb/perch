/**
 * Code bots in a QuickJS sandbox (spec §5.3 "code bots `export default bot({ onMessage, onSchedule,
 * onWebhook })` with @perch/bot-sdk in a QuickJS sandbox"; §9.3's ceiling; task 3.2).
 *
 * The bot is a file in a repository and it runs nowhere near the host: no `fetch`, no `process`, no
 * filesystem, no timers it can hide in. What it *can* do is call the tools its spec allows, through
 * the same registry a native bot uses — so a code bot has no permissions a form bot does not, and
 * the allow-list stays the one thing that decides.
 *
 * The shape is ADR-0033's, proven by spike 0.4.5: the sync release build, an interrupt handler for
 * the CPU slice, a memory limit, and host tools as QuickJS promises settled from the host with
 * `executePendingJobs()`, which is what makes `await perch.chat.post(…)` work inside bot code.
 */
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
} from "quickjs-emscripten";
import { quickJS } from "./quickjs.ts";
import { unlessStopped } from "./stop.ts";

/** What one run may take (spec §9.3: "a 200 ms CPU budget"). */
export type CodeBotLimits = {
  /** One uninterrupted slice of JavaScript, reset each time a tool answers. */
  cpuMs: number;
  /** The whole run, tool round trips included. */
  wallMs: number;
  memoryBytes: number;
  stackBytes: number;
  /** How many tool calls one run may make, so a loop of allowed calls is still a loop. */
  toolCalls: number;
  /** How many lines `perch.log` keeps. */
  logs: number;
  /** How many characters one of those lines keeps, and why a run failed. */
  line: number;
  /** And all of them together. */
  logText: number;
  /** How many characters a returned string keeps. Anything else is returned whole or not at all. */
  returned: number;
  /** The most one tool call may be handed. */
  args: number;
};

export const CODE_BOT_LIMITS: CodeBotLimits = {
  /** One uninterrupted slice of JavaScript, reset each time a tool answers. */
  cpuMs: 200,
  /** The whole run, tool round trips included. */
  wallMs: 15_000,
  memoryBytes: 16 * 1024 * 1024,
  stackBytes: 1024 * 1024,
  /** How many tool calls one run may make, so a loop of allowed calls is still a loop. */
  toolCalls: 32,
  /** How many lines `perch.log` keeps. */
  logs: 50,
  line: 2_000,
  logText: 32_000,
  // As much as a bot may say over the Bot API.
  returned: 40_000,
  args: 256 * 1024,
};

const CUT = "\n… (cut short)";

/** What set the bot off, handed to the handler as its first argument. */
export type CodeBotEvent =
  | { kind: "message"; payload: Record<string, unknown> }
  | { kind: "schedule"; payload: Record<string, unknown> }
  | { kind: "webhook"; payload: Record<string, unknown> };

const HANDLER: Record<CodeBotEvent["kind"], string> = {
  message: "onMessage",
  schedule: "onSchedule",
  webhook: "onWebhook",
};

/**
 * A host tool. `signal` aborts when the run ends — finished, failed, or out of time — so a tool that
 * is still waiting (a `wait_for_replies`, a slow `http_fetch`) can stop instead of answering a
 * sandbox that no longer exists.
 */
export type CodeBotTools = Record<
  string,
  (args: unknown, options: { signal: AbortSignal }) => Promise<unknown>
>;

export type CodeBotRun = {
  /** What the handler returned, when it returned something JSON can carry. */
  returned: unknown;
  /** Everything it said with `perch.log`, in order. */
  logs: string[];
  /** Which tools it called, in order — the run's own record of what it did. */
  calls: { name: string; ok: boolean }[];
  /** Why it stopped, when it stopped badly. `null` means it finished. */
  error: string | null;
};

/**
 * `export default bot({…})` is how the spec writes a code bot, and QuickJS has no module system.
 * The rewrite is the whole of the "build step": the default export becomes an assignment, and an
 * `import` is refused rather than silently ignored, because a bot that thinks it imported something
 * is a bot that will fail in a way nobody can read.
 */
export function prepare(code: string): string {
  if (/^\s*import\s/m.test(code)) {
    throw new Error("a code bot cannot import: everything it may use is on `perch`");
  }
  return code.replace(/^\s*export\s+default\s+/m, "globalThis.__bot = ");
}

type Sandbox = {
  runtime: QuickJSRuntime;
  ctx: QuickJSContext;
  /** What a handler returned, as `CodeBotRun.returned` has it. */
  returned: (handle: QuickJSHandle) => unknown;
  /** The value of a result, or a throw of what went wrong. The result is used up either way. */
  unwrap: (result: ReturnType<QuickJSContext["evalCode"]>) => QuickJSHandle;
  dispose: () => void;
};

/**
 * What cuts a value down before it leaves the sandbox, with the built-ins it needs taken before the
 * bot has run: a file that replaces them gets its own back.
 */
const CUTTERS = `(() => {
  const cut = Function.prototype.call.bind(String.prototype.slice);
  const json = JSON.stringify;
  return {
    cut: (value, most) => cut(value, 0, most),
    returned: (value, most) => {
      if (typeof value === "string") return "=" + cut(value, 0, most + 1);
      const text = json(value);
      return typeof text === "string" && text.length <= most ? text : "null";
    },
  };
})()`;

/** The preamble the bot is evaluated on top of: `bot()`, `perch`, and nothing else. */
function preamble(tools: readonly string[], line: number): string {
  const sugar = tools
    .map(
      (name) => `  ${JSON.stringify(name)}: (args) => __callJson(${JSON.stringify(name)}, args),`,
    )
    .join("\n");
  return `
globalThis.bot = (handlers) => {
  globalThis.__bot = handlers;
  return handlers;
};
globalThis.perch = {
  log: (...parts) => __log(parts.map((one) => (typeof one === "string" ? one : String(JSON.stringify(one))).slice(0, ${line + 1})).join(" ")),
${sugar}
};
`;
}

async function open(input: {
  tools: CodeBotTools;
  limits: CodeBotLimits;
  run: CodeBotRun;
  deadlineAt: number;
  /** `done` once the bot is, and what is left is to read what it came to. */
  slice: { until: number; done: boolean };
}): Promise<Sandbox> {
  const QuickJS = await quickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(input.limits.memoryBytes);
  runtime.setMaxStackSize(input.limits.stackBytes);
  // Two ceilings, and the run stops at whichever comes first: one slice of JavaScript, and the
  // whole run. A tool that takes a second is not the bot spinning; a loop after it is.
  runtime.setInterruptHandler(
    () => Date.now() > input.slice.until || (!input.slice.done && Date.now() > input.deadlineAt),
  );
  const ctx = runtime.newContext();

  const cutters = ctx.unwrapResult(ctx.evalCode(CUTTERS, "cutters.js"));
  const ask = (name: "cut" | "returned", value: QuickJSHandle, most: number): string | null => {
    const result = ctx
      .getProp(cutters, name)
      .consume((cutter) =>
        ctx.newNumber(most).consume((max) => ctx.callFunction(cutter, ctx.undefined, value, max)),
      );
    if (!result.error) return result.value.consume((text) => ctx.getString(text));
    result.error.dispose();
    return null;
  };
  const lengthOf = (handle: QuickJSHandle) =>
    ctx.typeof(handle) === "string"
      ? ctx.getProp(handle, "length").consume((length) => ctx.getNumber(length))
      : 0;
  /** A string out of the sandbox. How long it is is asked first, and no more than `most` is copied. */
  const words = (handle: QuickJSHandle, most: number): string => {
    if (lengthOf(handle) <= most) return ctx.getString(handle);
    return `${ask("cut", handle, most) ?? ""}${CUT}`;
  };

  let logged = 0;
  const log = ctx.newFunction("__log", (handle) => {
    const { logs } = input.run;
    const most = Math.min(input.limits.line, input.limits.logText - logged) - CUT.length;
    if (logs.length >= input.limits.logs || most <= 0) return;
    const line = words(handle, most);
    logged += line.length;
    logs.push(line);
  });
  ctx.setProp(ctx.global, "__log", log);
  log.dispose();

  // A run can end while a tool is still out: the wall clock does not wait for a slow fetch. From
  // then on every handle below belongs to a disposed context, so whatever settles late is dropped
  // here — touching a freed context throws inside a promise callback nobody catches, which ends
  // the process. `pending` lets dispose() free the promises nobody answered, so the runtime is
  // freed whole.
  let disposed = false;
  const pending = new Set<QuickJSDeferredPromise>();
  const ended = new AbortController();
  // Counted when the call is made, not when it answers: a loop that never awaits makes all its
  // calls before the first one settles.
  let started = 0;

  const call = ctx.newFunction("__call", (nameHandle, argsHandle) => {
    const name = words(nameHandle, 64);
    const heavy = lengthOf(argsHandle) > input.limits.args;
    const deferred = ctx.newPromise();
    pending.add(deferred);
    const impl = input.tools[name];
    const over = started >= input.limits.toolCalls;
    started += 1;
    let answer: Promise<unknown>;
    if (over || !impl || heavy) {
      const why = over
        ? "too many tool calls in one run"
        : impl
          ? "those arguments are too long"
          : `no tool ${name}`;
      answer = Promise.reject(new Error(why));
    } else {
      try {
        answer = impl(JSON.parse(ctx.getString(argsHandle)) as unknown, { signal: ended.signal });
      } catch (error) {
        answer = Promise.reject(error);
      }
    }
    const settle = (ok: boolean, outcome: unknown) => {
      if (disposed) return;
      pending.delete(deferred);
      try {
        input.run.calls.push({ name, ok });
        if (ok) {
          const value = ctx.newString(JSON.stringify(outcome ?? null));
          deferred.resolve(value);
          value.dispose();
        } else {
          const thrown = ctx.newError(outcome instanceof Error ? outcome.message : String(outcome));
          deferred.reject(thrown);
          thrown.dispose();
        }
      } catch {
        // The sandbox went away between the check and the answer; nothing is left to tell.
      }
    };
    void answer.then(
      (result) => settle(true, result),
      (error: unknown) => settle(false, error),
    );
    void deferred.settled.then(() => {
      if (disposed) return;
      try {
        // The bot gets a fresh slice for what it does with the answer, not the remains of the
        // last one — otherwise a bot that awaits twice trips on the second `await` rather than on
        // a loop.
        input.slice.until = Date.now() + input.limits.cpuMs;
        runtime.executePendingJobs();
      } catch {
        // As above: a run that has ended has no jobs left worth running.
      }
    });
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__call", call);
  call.dispose();

  ctx
    .unwrapResult(
      ctx.evalCode(
        "globalThis.__callJson = (name, args) => __call(name, JSON.stringify(args ?? null)).then(JSON.parse);",
      ),
    )
    .dispose();

  /** For what is read once the bot is done, which its own ceilings are not to cut into. */
  const anyway = <T>(read: () => T): T => {
    input.slice.until = Date.now() + input.limits.cpuMs;
    input.slice.done = true;
    return read();
  };
  const failure = (error: QuickJSHandle): Error => {
    const message = ctx.typeof(error) === "object" ? ctx.getProp(error, "message") : error.dup();
    const said = message.consume((one) =>
      ctx.typeof(one) === "string" ? words(one, input.limits.line) : reason(ctx.dump(one)),
    );
    return new Error(said || "it failed without saying why");
  };

  return {
    runtime,
    ctx,
    returned: (handle) => {
      const text = anyway(() => ask("returned", handle, input.limits.returned)) ?? "null";
      if (!text.startsWith("=")) return JSON.parse(text) as unknown;
      const said = text.slice(1);
      return said.length > input.limits.returned ? `${said.slice(0, -1)}${CUT}` : said;
    },
    unwrap: (result) => {
      if (!result.error) return result.value;
      throw anyway(() => result.error.consume(failure));
    },
    dispose: () => {
      disposed = true;
      cutters.dispose();
      ended.abort(new Error("the run has ended"));
      for (const deferred of pending) {
        try {
          deferred.dispose();
        } catch {
          // Already gone with its context; nothing to free.
        }
      }
      pending.clear();
      ctx.dispose();
      runtime.dispose();
    },
  };
}

/**
 * Runs one event through a code bot. Never throws for anything the bot did: a bot that loops, runs
 * out of memory, or throws comes back with `error` set, because that is a `bot_runs` row and not a
 * reason for the api to fall over.
 */
export async function runCodeBot(input: {
  code: string;
  event: CodeBotEvent;
  tools?: CodeBotTools;
  limits?: Partial<CodeBotLimits>;
  /** Ends the run where it is, with the signal's reason as its error. */
  signal?: AbortSignal | undefined;
}): Promise<CodeBotRun> {
  const limits = { ...CODE_BOT_LIMITS, ...input.limits };
  const run: CodeBotRun = { returned: null, logs: [], calls: [], error: null };
  const tools = input.tools ?? {};
  const deadlineAt = Date.now() + limits.wallMs;
  const slice = { until: Date.now() + limits.cpuMs, done: false };

  let prepared: string;
  try {
    prepared = prepare(input.code);
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
    return run;
  }

  let sb: Sandbox | null = null;
  try {
    input.signal?.throwIfAborted();
    sb = await open({ tools, limits, run, deadlineAt, slice });
    const ctx = sb.ctx;
    ctx.unwrapResult(ctx.evalCode(preamble(Object.keys(tools), limits.line), "perch.js")).dispose();
    sb.unwrap(ctx.evalCode(prepared, "bot.js")).dispose();

    const handler = HANDLER[input.event.kind];
    slice.until = Date.now() + limits.cpuMs;
    // Parsed in there and not written out as code, where a field called `__proto__` is not a field.
    const payload = JSON.stringify(JSON.stringify(input.event.payload));
    const started = ctx.evalCode(
      `(() => {
         const handlers = globalThis.__bot;
         if (!handlers || typeof handlers[${JSON.stringify(handler)}] !== "function") return null;
         return Promise.resolve(handlers[${JSON.stringify(handler)}](JSON.parse(${payload}), globalThis.perch));
       })()`,
      "run.js",
    );
    const handle = sb.unwrap(started);
    const settled = ctx.resolvePromise(handle);
    handle.dispose();
    sb.runtime.executePendingJobs();
    // The wall-clock ceiling has to hold even when the bot is waiting on a tool, where the
    // interrupt handler never fires.
    const value = await unlessStopped(
      input.signal,
      Promise.race([
        settled,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("the run took longer than it is allowed to")),
            Math.max(0, deadlineAt - Date.now()),
          ),
        ),
      ]),
    );
    run.returned = sb.unwrap(value).consume(sb.returned);
  } catch (error) {
    run.error = reason(error);
  } finally {
    try {
      sb?.dispose();
    } catch {
      // A runtime that died mid-interrupt cannot always be disposed; the process is not harmed.
    }
  }
  return run;
}

/**
 * A bot's own regular expression — a `keyword` trigger with `regex: true` — runs here rather than
 * on the api's engine. QuickJS's matcher calls the interrupt handler while it backtracks, so a
 * pattern that would take seconds on a long message stops at its budget instead of holding the
 * event loop every request shares. One small runtime serves every pattern, and it is built once.
 */
type PatternEngine = {
  ctx: QuickJSContext;
  test: QuickJSHandle;
  budget: { until: number };
};

let patternEngine: PatternEngine | null = null;
let patternLoading: Promise<void> | null = null;

/** Builds the pattern runtime; safe to call any number of times. */
export function loadPatternEngine(): Promise<void> {
  patternLoading ??= quickJS()
    .then((QuickJS) => {
      const runtime = QuickJS.newRuntime();
      runtime.setMemoryLimit(8 * 1024 * 1024);
      runtime.setMaxStackSize(512 * 1024);
      const budget = { until: Number.POSITIVE_INFINITY };
      runtime.setInterruptHandler(() => Date.now() > budget.until);
      const ctx = runtime.newContext();
      const test = ctx.unwrapResult(
        ctx.evalCode("(pattern, text) => new RegExp(pattern, 'i').test(text)", "pattern.js"),
      );
      patternEngine = { ctx, test, budget };
    })
    .catch(() => {
      // A load that failed is tried again by the next pattern; until then none matches.
      patternLoading = null;
    });
  return patternLoading;
}

/**
 * Whether `pattern` matches `text`, case-insensitively, decided within `budgetMs`. `null` when it
 * could not be decided: the engine is still loading, the pattern did not compile, or it ran out of
 * time or memory.
 */
export function testPattern(pattern: string, text: string, budgetMs: number): boolean | null {
  const engine = patternEngine;
  if (!engine) {
    void loadPatternEngine();
    return null;
  }
  const { ctx } = engine;
  const patternHandle = ctx.newString(pattern);
  const textHandle = ctx.newString(text);
  engine.budget.until = Date.now() + budgetMs;
  try {
    const result = ctx.callFunction(engine.test, ctx.undefined, patternHandle, textHandle);
    if (result.error) {
      result.error.dispose();
      return null;
    }
    const matched = ctx.dump(result.value) === true;
    result.value.dispose();
    return matched;
  } finally {
    engine.budget.until = Number.POSITIVE_INFINITY;
    patternHandle.dispose();
    textHandle.dispose();
  }
}

/** What to write in the ledger when a run stops badly, without a QuickJS handle in it. */
function reason(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const shaped = error as { name?: unknown; message?: unknown };
    const name = typeof shaped.name === "string" ? shaped.name : "";
    const message = typeof shaped.message === "string" ? shaped.message : "";
    if (name || message) return `${name}${name && message ? ": " : ""}${message}`;
  }
  return String(error);
}
