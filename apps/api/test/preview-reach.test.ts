import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Project, Workspace } from "@perch/db";
import type { ListeningPort, RunnerInfo, RunnerLink, RunnerNotification } from "@perch/events";
import type { Booted } from "../src/boot.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Which lane a preview takes (ADR-0173). A runner's `preview_host` is where the api would open a
 * connection itself, from inside its own network — so it is honoured only for runners the api can
 * vouch for: hosted runners the supervisor made, and the in-process runner of laptop mode. A
 * member's own machine is reached through its tunnel whatever it says about itself, and the direct
 * lane is only ever for a port the chosen runner reported.
 */

/** Whoever is looking; with a machine of nobody's in particular, it could be anybody. */
const WREN = crypto.randomUUID();
const ROBIN = crypto.randomUUID();

let booted: Booted;
const attached: string[] = [];

beforeAll(async () => {
  booted = await bootTestApp({});
}, 60_000);

afterEach(async () => {
  for (const id of attached.splice(0)) await booted.runners.detach(id);
});

afterAll(async () => {
  await booted.close();
});

/** A runner link that reports whatever ports it is told to, and is never actually called. */
function fakeRunner(
  id: string,
  info: Partial<RunnerInfo> & Pick<RunnerInfo, "kind">,
  workspaceId: string | null,
  ownerUserId: string | null = null,
) {
  const handlers = new Set<(notification: RunnerNotification) => void>();
  const link: RunnerLink = {
    id,
    info: { name: id, capabilities: {}, versions: {}, ...info },
    call: async () => {
      throw new Error("not called in this test");
    },
    onNotification: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close: async () => {},
    openStream: async () => {
      throw new Error("not opened in this test");
    },
  };
  booted.runners.attach(link, { workspaceId, ownerUserId });
  attached.push(id);
  return {
    listening(...ports: (number | ListeningPort)[]) {
      const params = { ports: ports.map((one) => (typeof one === "number" ? { port: one } : one)) };
      for (const handler of handlers) handler({ method: "ports.changed", params });
    },
  };
}

describe("preview lanes (ADR-0173)", () => {
  test("a member's local runner that names a host is still reached through its tunnel", () => {
    const ws = crypto.randomUUID();
    const laptop = crypto.randomUUID();
    fakeRunner(laptop, { kind: "local", preview_host: "10.0.0.5" }, ws).listening(8080);
    const reach = booted.previews.reach(ws, 8080, WREN);
    expect(reach.kind).toBe("tunnel");
    expect(reach.runnerId).toBe(laptop);
    expect("host" in reach).toBe(false);
  });

  test("a remote runner is treated the same way", () => {
    const ws = crypto.randomUUID();
    fakeRunner(crypto.randomUUID(), { kind: "remote", preview_host: "db.internal" }, ws).listening(
      3000,
    );
    expect(booted.previews.reach(ws, 3000, WREN).kind).toBe("tunnel");
  });

  test("a hosted runner that reported the port is proxied to directly", () => {
    const ws = crypto.randomUUID();
    const hosted = crypto.randomUUID();
    fakeRunner(hosted, { kind: "hosted", preview_host: "perch-runner-1" }, ws).listening(5173);
    const reach = booted.previews.reach(ws, 5173, WREN);
    expect(reach).toMatchObject({ kind: "direct", host: "perch-runner-1", runnerId: hosted });
  });

  test("a local runner listed first does not take a hosted runner's port", () => {
    const ws = crypto.randomUUID();
    fakeRunner(crypto.randomUUID(), { kind: "local", preview_host: "10.0.0.5" }, ws).listening(
      5173,
    );
    fakeRunner(
      crypto.randomUUID(),
      { kind: "hosted", preview_host: "perch-runner-2" },
      ws,
    ).listening(5173);
    expect(booted.previews.reach(ws, 5173, WREN)).toMatchObject({
      kind: "direct",
      host: "perch-runner-2",
    });
  });

  test("the direct lane is only for a port the runner reported", () => {
    const ws = crypto.randomUUID();
    fakeRunner(
      crypto.randomUUID(),
      { kind: "hosted", preview_host: "perch-runner-3" },
      ws,
    ).listening(5173);
    // 9000 was never reported: the api does not open a connection to it on the runner's host.
    expect(booted.previews.reach(ws, 9000, WREN).kind).toBe("tunnel");
  });

  test("the in-process runner of laptop mode keeps its loopback lane", () => {
    const ws = crypto.randomUUID();
    fakeRunner(
      `inprocess:${crypto.randomUUID()}`,
      { kind: "local", preview_host: "127.0.0.1" },
      null,
    ).listening(4321);
    expect(booted.previews.reach(ws, 4321, WREN)).toMatchObject({
      kind: "direct",
      host: "127.0.0.1",
    });
  });
});

describe("what is where, and for whom (ADR-0209)", () => {
  /** As much of a workspace and a project as the listing looks at. */
  const world = () => {
    const ws = crypto.randomUUID();
    const project = {
      id: crypto.randomUUID(),
      workspaceId: ws,
      config: null,
    } as unknown as Project;
    return { ws, workspace: { id: ws, slug: "nest" } as Workspace, project };
  };
  const listed = (at: ReturnType<typeof world>, userId: string) =>
    booted.previews
      .ports(at.workspace, at.project, userId)
      .map(({ port, runnerId }) => ({ port, runnerId }));

  test("a port a container keeps to itself is reached from inside it", () => {
    const ws = crypto.randomUUID();
    const hosted = crypto.randomUUID();
    const info = { kind: "hosted", preview_host: "3f2a9c1b7d44" } as const;
    fakeRunner(hosted, info, ws).listening(
      { port: 8000, address: "127.0.0.1" },
      { port: 5173, address: "::1" },
      { port: 3000, address: "0.0.0.0" },
      { port: 4000, address: "172.18.0.4" },
    );
    const kinds = [8000, 5173, 3000, 4000].map(
      (port) => booted.previews.reach(ws, port, WREN).kind,
    );
    expect(kinds).toEqual(["tunnel", "tunnel", "direct", "direct"]);
    expect(booted.previews.reach(ws, 8000, WREN).runnerId).toBe(hosted);
  });

  test("in laptop mode the api dials the address the port is bound to", () => {
    const ws = crypto.randomUUID();
    const info = { kind: "local", preview_host: "127.0.0.1" } as const;
    fakeRunner(`inprocess:${crypto.randomUUID()}`, info, null).listening(
      { port: 5173, address: "::1" },
      { port: 3000, address: "*" },
    );
    const host = (port: number) => {
      const reach = booted.previews.reach(ws, port, WREN);
      return reach.kind === "direct" ? reach.host : reach.kind;
    };
    expect([host(5173), host(3000)]).toEqual(["::1", "127.0.0.1"]);
  });

  test("two laptops on one port: each member has their own, and sees no other", () => {
    const at = world();
    const wrens = crypto.randomUUID();
    const robins = crypto.randomUUID();
    fakeRunner(wrens, { kind: "local" }, at.ws, WREN).listening(5173, 9229);
    fakeRunner(robins, { kind: "local" }, at.ws, ROBIN).listening(5173);
    expect(booted.previews.reach(at.ws, 5173, WREN).runnerId).toBe(wrens);
    expect(booted.previews.reach(at.ws, 5173, ROBIN).runnerId).toBe(robins);
    expect(listed(at, ROBIN)).toEqual([{ port: 5173, runnerId: robins }]);
    expect(listed(at, WREN).map((one) => one.port)).toEqual([5173, 9229]);
    // Somebody with no machine of their own has none of theirs to look at.
    expect(() => booted.previews.reach(at.ws, 5173, crypto.randomUUID())).toThrow("no runner");
  });

  test("a preview is the project's own dev server, and nothing else on the machine", () => {
    const at = world();
    const neighbour = crypto.randomUUID();
    fakeRunner(
      crypto.randomUUID(),
      { kind: "hosted", preview_host: "perch-runner-4" },
      at.ws,
    ).listening(
      { port: 3000, owner: { workspace_id: at.ws, project: at.project.id } },
      { port: 3001, owner: { workspace_id: at.ws, project: neighbour } },
      { port: 3002, owner: { workspace_id: crypto.randomUUID(), project: neighbour } },
      { port: 3003, owner: null },
      // A dev server in a container of its own is held by the engine: nobody can say whose it is.
      { port: 3004 },
    );
    expect(listed(at, WREN).map((one) => one.port)).toEqual([3000, 3004]);
    const reaches = (port: number, project?: string) => {
      try {
        return booted.previews.reach(at.ws, port, WREN, project).kind;
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    // A member's address names the workspace, and any project of it will do.
    expect([3000, 3001, 3002, 3003, 3004].map((port) => reaches(port))).toEqual([
      "direct",
      "direct",
      "forbidden",
      "forbidden",
      "direct",
    ]);
    // A share is of one project, whoever has its port by now.
    expect(reaches(3000, at.project.id)).toBe("direct");
    expect(reaches(3001, at.project.id)).toBe("forbidden");
  });
});
