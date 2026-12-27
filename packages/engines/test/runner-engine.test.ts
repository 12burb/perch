import { describe, expect, test } from "bun:test";
import type {
  ApiToRunnerMethod,
  EngineEvent,
  RunnerCallParams,
  RunnerLink,
  RunnerNotification,
} from "@perch/events";
import { RunnerRpcError } from "@perch/events";
import { runnerEngine } from "../src/runner-engine.ts";

/**
 * Task 1.8: the runner-hosted engine bridge maps createSession/send/respondPermission/cancel onto
 * §7.6 session.* calls and turns the runner's session.event notifications into the round's events.
 */

type Call = { method: ApiToRunnerMethod; params: unknown };

function fakeLink() {
  const calls: Call[] = [];
  const handlers = new Set<(n: RunnerNotification) => void>();
  let fail: string | null = null;
  let answer: (method: ApiToRunnerMethod) => unknown = () => ({});
  const timeouts: (number | undefined)[] = [];
  const link: RunnerLink = {
    id: "runner-1",
    info: { name: "fake", kind: "hosted", capabilities: {}, versions: {} } as never,
    async call<M extends ApiToRunnerMethod>(
      method: M,
      params: RunnerCallParams<M>,
      options?: { timeoutMs?: number },
    ) {
      calls.push({ method, params });
      timeouts.push(options?.timeoutMs);
      if (fail) throw new Error(fail);
      return answer(method);
    },
    onNotification(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async close() {},
  };
  const emit = (sessionId: string, event: EngineEvent, n?: number) => {
    const params = { session_id: sessionId, event, ...(n === undefined ? {} : { n }) };
    for (const handler of handlers) handler({ method: "session.event", params });
  };
  return {
    link,
    calls,
    timeouts,
    emit,
    answering: (next: typeof answer) => {
      answer = next;
    },
    setFail: (message: string | null) => {
      fail = message;
    },
    get subscribers() {
      return handlers.size;
    },
  };
}

const sessionId = "0190f2d0-0000-7000-8000-0000000000e2";
const params = {
  sessionId,
  workspaceId: "0190f2d0-0000-7000-8000-000000000001",
  projectId: "0190f2d0-0000-7000-8000-0000000000b1",
  userId: "0190f2d0-0000-7000-8000-0000000000aa",
  model: { provider: "anthropic", modelId: "claude-sonnet-5" },
  mode: "plan" as const,
};

describe("the runner-hosted engine bridge (task 1.8)", () => {
  test("calls map onto session.* and notifications become the round", async () => {
    const fake = fakeLink();
    const engine = runnerEngine({ id: "acp", link: fake.link });
    expect(fake.subscribers).toBe(1);
    await engine.createSession({ ...params, env: { NODE_ENV: "test" } });
    expect(fake.calls[0]).toEqual({
      method: "session.create",
      params: {
        workspace_id: params.workspaceId,
        user_id: params.userId,
        session_id: sessionId,
        project: params.projectId,
        engine: "acp",
        model: params.model,
        mode: "plan",
        env: { NODE_ENV: "test" },
      },
    });

    const seen: EngineEvent[] = [];
    const round = (async () => {
      const options = { mode: "build" as const, userId: params.userId };
      for await (const e of engine.send(sessionId, { text: "go" }, options)) seen.push(e);
    })();
    await Bun.sleep(5);
    expect(fake.calls[1]).toMatchObject({
      method: "session.send",
      params: { session_id: sessionId, turn: { text: "go" }, mode: "build" },
    });
    fake.emit(sessionId, { type: "text", delta: "hi" });
    fake.emit("0190f2d0-0000-7000-8000-00000000ffff", { type: "text", delta: "someone else's" });
    fake.emit(sessionId, { type: "permission", id: "p1", tool: "exec", args: {} });
    await Bun.sleep(5);
    await engine.respondPermission(sessionId, "p1", "allow", params.userId);
    expect(fake.calls[2]).toMatchObject({
      method: "session.permission",
      params: { session_id: sessionId, permission_id: "p1", answer: "allow" },
    });
    fake.emit(sessionId, { type: "done" });
    await round;
    expect(seen).toEqual([
      { type: "text", delta: "hi" },
      { type: "permission", id: "p1", tool: "exec", args: {} },
      { type: "done" },
    ]);

    await engine.cancel(sessionId);
    expect(fake.calls.at(-1)).toMatchObject({ method: "session.cancel" });
    await engine.close?.(sessionId);
    await expect(engine.cancel(sessionId)).rejects.toMatchObject({ code: "unknown_session" });
    engine.dispose();
    expect(fake.subscribers).toBe(0);
  });

  test("a turn and an answer carry whoever is acting, not the session's owner (ADR-0196)", async () => {
    // A runner on somebody's own machine compares this id with its owner. Signed as the owner every
    // time, that check compared the owner with himself.
    const somebodyElse = "0190f2d0-0000-7000-8000-0000000000bb";
    const fake = fakeLink();
    const engine = runnerEngine({ id: "acp", link: fake.link });
    await engine.createSession(params);
    const round = (async () => {
      for await (const _ of engine.send(sessionId, { text: "go" }, { userId: somebodyElse })) {
        // the round only has to run
      }
    })();
    await Bun.sleep(5);
    await engine.respondPermission(sessionId, "p1", "allow", somebodyElse);
    // Stop is open to every member, so it goes out as the session's own.
    await engine.cancel(sessionId);
    fake.emit(sessionId, { type: "done" });
    await round;
    expect(
      fake.calls.map(({ method, params: sent }) => [method, (sent as { user_id: string }).user_id]),
    ).toEqual([
      ["session.create", params.userId],
      ["session.send", somebodyElse],
      ["session.permission", somebodyElse],
      ["session.cancel", params.userId],
    ]);
  });

  const text = (delta: string): EngineEvent => ({ type: "text", delta });
  const follow = (engine: ReturnType<typeof runnerEngine>) => {
    const seen: EngineEvent[] = [];
    const over = (async () => {
      const options = { userId: params.userId };
      for await (const event of engine.send(sessionId, { text: "go" }, options)) seen.push(event);
    })();
    return { seen, over };
  };

  test("opening a session is given as long as an agent may take to start, and says what came of it", async () => {
    const fake = fakeLink();
    fake.answering(() => ({ engine_session_id: "s-1", resumed: true, takes: ["text"] }));
    const engine = runnerEngine({ id: "acp", link: fake.link });
    expect(await engine.createSession({ ...params, resume: "s-1" })).toEqual({
      id: sessionId,
      engineSessionId: "s-1",
      resumed: true,
      takes: ["text"],
    });
    expect(fake.calls[0]?.params).toMatchObject({ resume: "s-1" });
    expect(fake.timeouts[0]).toBeGreaterThan(180_000);
  });

  test("a runner that has no such session is told apart, and the session let go of", async () => {
    for (const error of [
      new RunnerRpcError(-32404, `unknown session ${sessionId}`),
      new RunnerRpcError(-32602, `unknown session ${sessionId}`),
    ]) {
      const fake = fakeLink();
      const engine = runnerEngine({ id: "acp", link: fake.link });
      await engine.createSession(params);
      fake.answering(() => {
        throw error;
      });
      await expect(follow(engine).over).rejects.toMatchObject({ code: "unknown_session" });
      const calls = fake.calls.length;
      await expect(engine.cancel(sessionId)).rejects.toMatchObject({ code: "unknown_session" });
      expect(fake.calls.length).toBe(calls);
    }
  });

  test("closing a session ends its round here and its agent there", async () => {
    const fake = fakeLink();
    const engine = runnerEngine({ id: "acp", link: fake.link });
    await engine.createSession(params);
    const { seen, over } = follow(engine);
    await Bun.sleep(5);
    fake.emit(sessionId, text("hi"), 1);
    await engine.close?.(sessionId);
    await over;
    expect(seen).toEqual([text("hi")]);
    expect(fake.calls.at(-1)?.method).toBe("session.close");
    fake.answering(() => {
      throw new RunnerRpcError(-32601, "unknown method session.close");
    });
    await engine.createSession(params).catch(() => {});
    await engine.close?.(sessionId);
  });

  test("a round goes on over the runner's next connection, with what was said in between", async () => {
    const [first, second] = [fakeLink(), fakeLink()];
    const [before, after] = [first, second].map(({ link }) => runnerEngine({ id: "acp", link }));
    if (!before || !after) throw new Error("two engines");
    await before.createSession(params);
    const { seen, over } = follow(before);
    await Bun.sleep(5);
    // The end of the round before, still on its way.
    first.emit(sessionId, { type: "done" }, 40);
    first.emit(sessionId, text("a"), 1);
    let ask: ((said: unknown) => void) | undefined;
    second.answering((method) =>
      method === "session.events" ? new Promise((resolve) => (ask = resolve)) : {},
    );
    expect(before.handOver?.(sessionId, after)).toBe(true);
    // What is said now waits for what was said before it.
    second.emit(sessionId, text("d"), 4);
    await Bun.sleep(5);
    expect(second.calls.at(-1)).toMatchObject({ method: "session.events", params: { after: 1 } });
    ask?.({
      events: [
        { n: 2, event: text("b") },
        { n: 3, event: text("c") },
        { n: 4, event: text("d") },
      ],
    });
    await Bun.sleep(5);
    second.emit(sessionId, { type: "done" }, 5);
    await over;
    expect(seen).toEqual([...["a", "b", "c", "d"].map(text), { type: "done" }]);
    await after.cancel(sessionId);
    expect(second.calls.at(-1)?.method).toBe("session.cancel");
  });

  test("what a runner no longer knows of a round is said to be missing, and a round it lost is over", async () => {
    const links = [fakeLink(), fakeLink(), fakeLink()];
    const [one, two, three] = links.map(({ link }) => runnerEngine({ id: "acp", link }));
    if (!one || !two || !three) throw new Error("three engines");
    await one.createSession(params);
    const { seen, over } = follow(one);
    await Bun.sleep(5);
    links[1]?.answering(() => ({ events: [{ n: 9, event: text("late") }] }));
    one.handOver?.(sessionId, two);
    await Bun.sleep(5);
    expect(seen.map((event) => event.type)).toEqual(["tool_call", "tool_result", "text"]);
    links[2]?.answering(() => {
      throw new RunnerRpcError(-32404, "unknown session");
    });
    two.handOver?.(sessionId, three);
    await over;
    expect(seen.at(-1)).toMatchObject({ type: "error" });
  });

  test("a failed session.create leaves nothing behind; a project is required", async () => {
    const fake = fakeLink();
    const engine = runnerEngine({ id: "opencode", link: fake.link });
    fake.setFail("runner says no");
    await expect(engine.createSession(params)).rejects.toThrow(/runner says no/);
    await expect(engine.cancel(sessionId)).rejects.toMatchObject({ code: "unknown_session" });
    fake.setFail(null);
    await expect(engine.createSession({ ...params, projectId: undefined })).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
