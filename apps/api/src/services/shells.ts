/**
 * Ending the shells of somebody who has left a workspace (ADR-0199): open, waiting to be reopened, and
 * the tmux sessions behind them, which outlive the runner's own process.
 *
 * A runner can be away at that moment, for the seconds the api takes to restart or for a weekend, and a
 * call to one can fail. So a removal writes down, in its own transaction, what each runner of the
 * workspace has to end (repos/shells.ts), and that is crossed off once the runner has done it. What is
 * left is asked for when the runner registers. Somebody who is a member again by then keeps what they
 * have: they may be working in it.
 */
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Db } from "@perch/db";
import { JSON_RPC_ERRORS, type RunnerLink } from "@perch/events";
import type { Logger } from "pino";
import { type Leaver, oweShells, settleShells, shellsOwed } from "../repos/shells.ts";
import { findMembership } from "../repos/workspaces.ts";
import { isInProcess, type RunnerRegistry } from "../runners/registry.ts";

export type LeaversShellsDeps = { db: Db; bus: Bus; registry: RunnerRegistry; log: Logger };

const keyOf = (link: RunnerLink, who: Leaver) => `${link.id}:${who.workspaceId}:${who.userId}`;

export class LeaversShells {
  /** What is being ended right now, by runner and person. */
  private readonly ending = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly off: Unsubscribe;

  constructor(private readonly deps: LeaversShellsDeps) {
    this.off = deps.bus.subscribe("runner.registered", (event) => {
      const { runnerId } = event.payload;
      // Not waited for: a runner is there to be used before the last of these has been ended.
      void this.catchUp(runnerId).catch((error: unknown) => {
        deps.log.warn({ err: error, runnerId }, "leavers' shells could not be looked up");
      });
    });
  }

  /**
   * Ends every shell somebody has in a workspace on one runner; they have just been removed, which
   * wrote it down. `ptyIds` are the ones known by id, which is all that a runner from before
   * `pty.end` can be asked for.
   */
  end(link: RunnerLink, who: Leaver, ptyIds: readonly string[] = []): Promise<void> {
    return this.inTurn(link, who, () => this.ask(link, who, ptyIds));
  }

  /** The same some time after they left, unless they are a member again. */
  endUnlessBack(link: RunnerLink, who: Leaver, ptyIds: readonly string[] = []): Promise<void> {
    const { db } = this.deps;
    return this.inTurn(link, who, async () => {
      if (await findMembership(db, who.workspaceId, who.userId)) return true;
      if (!isInProcess(link)) await oweShells(db, [link.id], who);
      return await this.ask(link, who, ptyIds);
    });
  }

  /**
   * Resolves when nothing of somebody's is being ended on a runner any more. Whoever comes back waits
   * for this before a shell of theirs is opened, so the end of the old ones never takes the new one.
   */
  async ended(link: RunnerLink, who: Leaver): Promise<void> {
    await this.ending.get(keyOf(link, who));
  }

  /** Nothing more is asked or crossed off; what is still owed stays written down. */
  stop(): void {
    this.stopped = true;
    this.off();
  }

  /** What a runner that has just registered still owes, one person at a time. */
  private async catchUp(runnerId: string): Promise<void> {
    const link = this.deps.registry.get(runnerId)?.link;
    if (!link) return;
    for (const who of await shellsOwed(this.deps.db, runnerId)) {
      // Gone again, or replaced: whoever registers next is asked for the rest.
      if (this.stopped || this.deps.registry.get(runnerId)?.link !== link) return;
      await this.endUnlessBack(link, who);
    }
  }

  /**
   * One at a time for a person on a runner, and crossed off when that was all of it. Never throws:
   * what was not ended stays written down for when the runner registers again.
   */
  private inTurn(link: RunnerLink, who: Leaver, work: () => Promise<boolean>): Promise<void> {
    const key = keyOf(link, who);
    const done = (this.ending.get(key) ?? Promise.resolve())
      .then(work)
      .then(async (all) => {
        // The runner in this process has no row to owe by: it is there for as long as the api is.
        if (all && !this.stopped && !isInProcess(link)) {
          await settleShells(this.deps.db, link.id, who);
        }
      })
      .catch((error: unknown) => {
        if (this.stopped) return;
        const fields = { err: error, runnerId: link.id, ...who };
        this.deps.log.warn(fields, "a leaver's shells were not ended");
      })
      .finally(() => {
        if (this.ending.get(key) === done) this.ending.delete(key);
      });
    this.ending.set(key, done);
    return done;
  }

  /** Whether that was all of them. */
  private async ask(link: RunnerLink, who: Leaver, ptyIds: readonly string[]): Promise<boolean> {
    const ctx = { workspace_id: who.workspaceId, user_id: who.userId };
    try {
      await link.call("pty.end", ctx);
      return true;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // Somebody's own machine serves nobody else, so it has none of this person's to end.
      if (code === JSON_RPC_ERRORS.forbidden) return true;
      if (code !== JSON_RPC_ERRORS.methodNotFound) throw error;
      for (const pty_id of ptyIds) await link.call("pty.close", { ...ctx, pty_id });
      // A runner from before `pty.end` leaves the tmux sessions: it is asked again once it is updated.
      return false;
    }
  }
}
