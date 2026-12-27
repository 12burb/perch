/**
 * What a session's life is (ADR-0213): its states, and every move from one to another. Nothing else
 * writes `coding_sessions.status`. A move says which states it starts from and is made in one
 * statement with that condition, so whichever of two gets there first is the one that counts, and
 * nothing that was on its way brings back a session that has ended.
 *
 * - `idle`: nobody is at work; its round was done, or it has had none.
 * - `running`: a round is going, or Perch is at what follows one, the commit and the project's tests.
 * - `needs_you`: a permission waits, or the testing loop gave up; `status_message` says so then.
 * - `stopped`: somebody ended its round before it was done. The next turn goes on from there.
 * - `error`: its round failed, or was given up on. The next turn goes on from there too.
 * - `ended`: over. A fork goes on from it, and nothing else does.
 *
 * An unattended session (ADR-0133) goes on from `idle` or `stopped` to `ended` by itself.
 * `stopped_at` is what still says that it was stopped then.
 */
import type { CodingSessionStatus } from "@perch/db";

type Move = { from: readonly CodingSessionStatus[]; to: CodingSessionStatus };

/** Where a turn may be sent from: nothing is going on, whatever came of the last round. */
const RESTING = ["idle", "needs_you", "stopped", "error"] as const;
/** While a round is on. */
const AT_WORK = ["running", "needs_you"] as const;

export const SESSION_MOVES = {
  /** A turn is on the transcript and its round begins. */
  turn: { from: RESTING, to: "running" },
  /** The agent waits for somebody's yes. */
  asked: { from: ["running"], to: "needs_you" },
  answered: { from: ["needs_you"], to: "running" },
  /** The agent is done, and Perch says what it is at now. */
  after: { from: ["running", "needs_you"], to: "running" },
  finished: { from: AT_WORK, to: "idle" },
  /** Also before the round began, while its agent was being started. */
  stopped: { from: [...RESTING, "running"], to: "stopped" },
  /** The engine's own error, one that could not be started, and a round that was given up on. */
  failed: { from: [...RESTING, "running"], to: "error" },
  /** The testing loop is out of tries. */
  parked: { from: ["running", "idle"], to: "needs_you" },
  /** The api that had the round is gone (`interruptSessions`). */
  interrupted: { from: AT_WORK, to: "error" },
  ended: { from: [...RESTING, "running"], to: "ended" },
} as const satisfies Record<string, Move>;

export type SessionMove = keyof typeof SESSION_MOVES;
