import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type CodingSession, createDb, type DbHandle, type Project } from "@perch/db";
import { JSON_RPC_ERRORS, type RunnerLink, RunnerRpcError } from "@perch/events";
import { type KeepWorkDeps, keepWork } from "../src/services/keep-work.ts";

/**
 * What an agent wrote is committed only as it was read (ADR-0202). Something still writing there, a
 * build or a server the agent left on, is no reason to leave the work: it is read again, as often as
 * shipping a branch does (ADR-0227), and only then left with the reason.
 */
let db: DbHandle;
beforeAll(async () => {
  db = await createDb({ url: "pglite://memory" });
  await db.migrate();
});
afterAll(() => db.close());

const session = {
  userId: "019a0000-0000-7000-8000-000000000001",
  worktree: "perch/nest-1",
  title: "Twigs",
} as CodingSession;
const project = { id: "p", workspaceId: "w" } as Project;

/** A worktree that is written to while it is read, this many times. */
function busy(times: number) {
  const committed: string[] = [];
  const read: string[] = [];
  let tree = 0;
  const link = {
    info: { kind: "hosted" },
    call: async (method: string, params: { tree?: string }) => {
      if (method === "worktree.status") {
        read.push(`t${tree}`);
        const diff = `+++ b/twigs.txt\n+${tree}\n`;
        const at = { path: "/w", own: true, branch: "perch/nest-1" };
        return { ...at, files: ["twigs.txt"], changed: 1, tree: `t${tree}`, diff };
      }
      if (tree < times) tree += 1;
      if (params.tree !== `t${tree}`) {
        throw new RunnerRpcError(JSON_RPC_ERRORS.conflict, "the files have changed");
      }
      committed.push(params.tree);
      return { commit: "c", branch: "perch/nest-1" };
    },
  } as unknown as RunnerLink;
  return { link, committed, read };
}

describe("keeping what an agent wrote while something still writes", () => {
  const scanned: string[] = [];
  const deps = (): KeepWorkDeps => ({
    db: db.db,
    policy: {
      secretsIn: async (_scope, diff) => {
        scanned.push(diff);
        return [];
      },
      violated: async () => {},
    },
  });

  test("it is read again, and what was read last is committed", async () => {
    scanned.length = 0;
    const { link, committed, read } = busy(2);
    expect(await keepWork(deps(), { session, project, link })).toEqual({
      kind: "committed",
      branch: "perch/nest-1",
      commit: "c",
    });
    expect(read).toEqual(["t0", "t1", "t2"]);
    expect(committed).toEqual(["t2"]);
    // Each of them for secrets, too.
    expect(scanned).toHaveLength(3);
  });

  test("three times at the most, and then it stays with the reason", async () => {
    const { link, committed, read } = busy(100);
    expect(await keepWork(deps(), { session, project, link })).toMatchObject({
      kind: "left",
      reason: "refused",
      detail: "the files have changed",
    });
    expect(read).toHaveLength(3);
    expect(committed).toEqual([]);
  });
});
