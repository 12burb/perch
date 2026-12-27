/**
 * The rails on bots tagging bots (spec §5.4; task 2.7).
 *
 * A mention is the collaboration primitive, which is what makes it dangerous: two bots that answer
 * each other will do it forever, and each turn costs money. So every hop is counted, the pair that
 * keeps bouncing is stopped, and a conversation spends what the bot that started it was given and
 * no more.
 *
 * All of it is arithmetic over the hops that have already happened, so the rule a chain is held to
 * can be read here rather than inferred from what a database did.
 */
import type { ChainMode } from "@perch/db";

/** Spec §5.4: "hop limit per root request (default 6)". */
export const DEFAULT_MAX_HOPS = 6;

/** One hop that has already happened. */
export type Hop = {
  fromType: "user" | "bot" | "system";
  fromId: string;
  toBotId: string;
  mode: ChainMode;
  costUsd: number;
  /** What is set aside for it while it runs, because what it costs is known when it ends. */
  heldUsd?: number | undefined;
};

export type ChainState = {
  /** Every hop of this thread so far, oldest first. */
  hops: Hop[];
  /** What the whole conversation may spend, from the bot that started it; null is uncapped. */
  budgetUsd: number | null;
  maxHops?: number;
  /**
   * How many of these hops had happened when a person last let the thread carry on. The hop limit and
   * the repeat pair are counted from there: a yes that left them where they were would be no way on.
   */
  countedFrom?: number | undefined;
  /**
   * What a fan-out promised each specialist of the root's budget, by bot id (spec §5.4 "per-thread
   * token/dollar budget inherited from the root and split across hops"; task 3.10).
   *
   * A pool alone is first-come-first-served: the first child to run can spend everything and the
   * other two get a refusal for a reason that is not about them. A share is the orchestrator saying
   * how much of the pool is whose, so three specialists asked at once each get their third. It is
   * a ceiling on what that bot has cost the thread in all.
   */
  shares?: Record<string, number> | undefined;
};

/** `held` is no reason to pause: the money is there, and set aside for runs that will end. */
export type BreakerKind = "self" | "hops" | "repeat" | "budget" | "held";
export type ChainVerdict =
  | { ok: true; hop: number; spentUsd: number; leftUsd: number | null }
  | { ok: false; kind: BreakerKind; reason: string };

/** What a chain has cost so far. */
export function spent(state: ChainState): number {
  return state.hops.reduce((total, hop) => total + hop.costUsd, 0);
}

/** What one bot has cost this thread, which is what its share is measured against. */
export function spentBy(state: ChainState, botId: string): number {
  return state.hops
    .filter((hop) => hop.toBotId === botId)
    .reduce((total, hop) => total + hop.costUsd, 0);
}

/** What is set aside for the hops still running, or for those to one bot. */
export function setAside(state: ChainState, botId?: string): number {
  return state.hops
    .filter((hop) => botId === undefined || hop.toBotId === botId)
    .reduce((total, hop) => total + (hop.heldUsd ?? 0), 0);
}

/** What one bot may still cost this thread by its share, or null when it was given none. */
export function shareLeft(state: ChainState, botId: string): number | null {
  const share = state.shares?.[botId];
  if (share === undefined) return null;
  return Math.max(share - spentBy(state, botId) - setAside(state, botId), 0);
}

/**
 * The bot-to-bot hops the limit counts (spec §5.4 "per root request"): those since somebody who is
 * not a bot last asked for something, or since a person let the thread carry on. A person tagging a
 * bot is not one.
 */
export function botHops(state: ChainState): Hop[] {
  const asked = state.hops.findLastIndex((hop) => hop.fromType !== "bot");
  const from = Math.max(asked, state.countedFrom ?? 0, 0);
  return state.hops.slice(from).filter((hop) => hop.fromType === "bot");
}

function samePair(a: { fromId: string; toBotId: string }, b: { fromId: string; toBotId: string }) {
  return (
    (a.fromId === b.fromId && a.toBotId === b.toBotId) ||
    (a.fromId === b.toBotId && a.toBotId === b.fromId)
  );
}

/**
 * Whether this hop may happen. The reasons are the spec's rails, in the order that matters: a bot
 * never tags itself, a chain goes only so far, a pair that has already bounced twice does not get a
 * third, and nothing runs on a budget that is gone.
 */
export function mayHop(
  state: ChainState,
  next: { fromType: "user" | "bot" | "system"; fromId: string; toBotId: string },
): ChainVerdict {
  if (next.fromId === next.toBotId) {
    return { ok: false, kind: "self", reason: "a bot does not answer itself" };
  }
  const hops = botHops(state);
  const max = state.maxHops ?? DEFAULT_MAX_HOPS;
  if (next.fromType === "bot" && hops.length >= max) {
    return {
      ok: false,
      kind: "hops",
      reason: `this chain has taken its ${max} hops`,
    };
  }
  // A → B → A → B: the last two hops were between these two, and this would be the third.
  const last = hops.slice(-2);
  if (
    next.fromType === "bot" &&
    last.length === 2 &&
    last.every((hop) => samePair(hop, next)) &&
    last[0]?.fromId !== last[1]?.fromId
  ) {
    return {
      ok: false,
      kind: "repeat",
      reason: "these two have been going back and forth",
    };
  }
  const already = spent(state);
  if (state.budgetUsd !== null && already >= state.budgetUsd) {
    return {
      ok: false,
      kind: "budget",
      reason: "this conversation has spent its budget",
    };
  }
  const held = setAside(state);
  if (state.budgetUsd !== null && already + held >= state.budgetUsd) {
    return {
      ok: false,
      kind: "held",
      reason:
        "what is left of this conversation's budget is set aside for the answers still being written; ask again when they are done",
    };
  }
  // A share is this one's alone: spending it stops this bot, and leaves the others theirs.
  const share = state.shares?.[next.toBotId];
  if (share !== undefined && spentBy(state, next.toBotId) >= share) {
    return {
      ok: false,
      kind: "budget",
      reason: "this bot has spent the share of the thread it was given",
    };
  }
  if (shareLeft(state, next.toBotId) === 0) {
    return {
      ok: false,
      kind: "held",
      reason: "this bot is still writing the answer its share of the thread is set aside for",
    };
  }
  return {
    ok: true,
    hop: state.hops.length + 1,
    spentUsd: already,
    leftUsd: state.budgetUsd === null ? null : Math.max(state.budgetUsd - already - held, 0),
  };
}

/** What the thread's header says: who is in it, how far it has gone, what it has cost. */
export type ChainSummary = {
  hops: number;
  bots: string[];
  costUsd: number;
  broken: string | null;
};

export function summarize(state: ChainState, breakerReason: string | null = null): ChainSummary {
  const bots = new Set<string>();
  for (const hop of state.hops) {
    if (hop.fromType === "bot") bots.add(hop.fromId);
    bots.add(hop.toBotId);
  }
  return {
    hops: state.hops.length,
    bots: [...bots],
    costUsd: Math.round(spent(state) * 1e6) / 1e6,
    broken: breakerReason,
  };
}
