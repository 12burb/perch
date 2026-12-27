/**
 * Budgets and what has been spent against them (spec §10's Phase 4 line; task 4.2).
 *
 * A budget is a ceiling a workspace sets: for itself, for a person, or for a bot. It is counted
 * from `usage_events` — the same ledger the gateway writes and a bot run writes — so there is one
 * answer to "what has this cost" rather than one per feature.
 *
 * Two doors: a **warning** when the spend crosses the fraction the budget names, and a **stop** when
 * it reaches the limit, which every spender checks before spending. Each is said once on the bus for
 * a budget and its window, however many calls run into it.
 */
import type { Bus } from "@perch/bus";
import type { Budget, BudgetPeriod, BudgetSubject, Db, DbHandle } from "@perch/db";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import {
  budgetFor,
  type Ceiling,
  deleteBudget,
  lastBudgetEvent,
  listBudgets,
  setBudget,
} from "../repos/budgets.ts";
import {
  spentBy,
  USAGE_SLICES,
  type UsageGroup,
  type UsageSlice,
  usageBy,
  usageTotal,
} from "../repos/virtual-keys.ts";

export type BudgetsDeps = { db: DbHandle; bus: Bus; log: Logger };

export type Subject = { type: BudgetSubject; id?: string | null };

/** Who a subject is, as a row's `subject_id`: a workspace's own budget is the workspace's. */
function idOf(workspaceId: string, subject: Subject): string {
  return subject.type === "workspace" ? workspaceId : (subject.id ?? "");
}

/** What a check answers with: whether to go on, and what is left. */
export type Verdict =
  | { ok: true; remainingUsd: number | null }
  | { ok: false; reason: string; subject: Subject; spentUsd: number; limitUsd: number };

const DAY_MS = 86_400_000;

function windowStart(period: BudgetPeriod, now: Date): Date | null {
  if (period === "day") return new Date(now.getTime() - DAY_MS);
  if (period === "month") return new Date(now.getTime() - 30 * DAY_MS);
  return null;
}

/** A budget as a line to be told about: since its window began, or since it was last changed. */
function ceilingOf(budget: Budget, now: Date): Ceiling {
  const { workspaceId, subjectType, subjectId, updatedAt } = budget;
  const began = windowStart(budget.period, now);
  const since = began && began > updatedAt ? began : updatedAt;
  return { workspaceId, subjectType, subjectId, limitUsd: Number(budget.limitUsd), since };
}

function nameOf(subject: Subject): string {
  return subject.type === "workspace" ? "this workspace" : `this ${subject.type}`;
}

export class BudgetsService {
  /** What is set aside for the runs that are going on, by the subject whose budget it is under. */
  private readonly aside = new Map<string, number>();
  /** When each ceiling's warning and stop were last said, by event and ceiling. */
  private readonly said = new Map<string, Date>();

  constructor(private readonly deps: BudgetsDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  list(workspaceId: string): Promise<Budget[]> {
    return listBudgets(this.db, workspaceId);
  }

  async set(input: {
    workspaceId: string;
    subjectType: BudgetSubject;
    subjectId?: string | null;
    limitUsd: number;
    period: BudgetPeriod;
    warnAt?: number;
    by: ActorContext;
  }): Promise<Budget> {
    if (input.subjectType !== "workspace" && !input.subjectId) {
      throw PerchError.validation(`a ${input.subjectType} budget needs a subject`);
    }
    const warnAt = input.warnAt ?? 0.8;
    if (warnAt < 0 || warnAt > 1) throw PerchError.validation("warn_at is a fraction of the limit");
    const { workspaceId, subjectType } = input;
    const subjectId = idOf(workspaceId, { type: subjectType, id: input.subjectId });
    const was = await budgetFor(this.db, workspaceId, { type: subjectType, id: subjectId });
    const row = await setBudget(this.db, {
      workspaceId,
      subjectType,
      subjectId,
      limitUsd: input.limitUsd,
      period: input.period,
      warnAt,
    });
    await this.deps.bus.publish(
      "budget.set",
      {
        workspaceId,
        budgetId: row.id,
        subjectType,
        subjectId,
        limitUsd: Number(row.limitUsd),
        period: row.period,
        ...(was ? { previousUsd: Number(was.limitUsd) } : {}),
      },
      input.by,
    );
    return row;
  }

  async remove(workspaceId: string, id: string, by: ActorContext): Promise<void> {
    const row = await deleteBudget(this.db, workspaceId, id);
    if (!row) throw PerchError.notFound("budget");
    await this.deps.bus.publish(
      "budget.removed",
      {
        workspaceId,
        budgetId: row.id,
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        limitUsd: Number(row.limitUsd),
      },
      by,
    );
  }

  /**
   * The ledger, added up the way somebody asked for (spec §7.1 `usage?from&to&group_by`). The total
   * is the whole of it, also when there were more slices than are shown.
   */
  async usage(
    workspaceId: string,
    options: { group: UsageGroup; from?: Date; to?: Date },
  ): Promise<{ totalUsd: number; slices: UsageSlice[]; truncated: boolean }> {
    const window = {
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
    };
    const slices = await usageBy(this.db, workspaceId, options.group, window);
    return {
      totalUsd: await usageTotal(this.db, workspaceId, window),
      slices: slices.slice(0, USAGE_SLICES),
      truncated: slices.length > USAGE_SLICES,
    };
  }

  /** What one subject has spent inside its own budget's window, and its ceiling. */
  async standing(
    workspaceId: string,
    subject: Subject,
    now = new Date(),
  ): Promise<{ budget: Budget | null; spentUsd: number; remainingUsd: number | null }> {
    const budget = await budgetFor(this.db, workspaceId, {
      type: subject.type,
      id: idOf(workspaceId, subject),
    });
    if (!budget) return { budget: null, spentUsd: 0, remainingUsd: null };
    const spentUsd = await spentBy(this.db, workspaceId, subject, windowStart(budget.period, now));
    const limitUsd = Number(budget.limitUsd);
    return { budget, spentUsd, remainingUsd: Math.round((limitUsd - spentUsd) * 1e6) / 1e6 };
  }

  /**
   * Whether these subjects may spend. Every one of them is checked, because a person inside their
   * own budget is still inside the workspace's — the tightest ceiling wins, and the first one that
   * is reached is the one said out loud.
   */
  async check(
    workspaceId: string,
    subjects: readonly Subject[],
    by: ActorContext,
    now = new Date(),
  ): Promise<Verdict> {
    return await this.checked(workspaceId, subjects, by, now, () => 0);
  }

  /**
   * The same question for a run, which is asked once and costs what it costs: when it may start,
   * `usd` is set aside under every one of these budgets until the caller lets go of it, because runs
   * that begin together would otherwise all find the budget unspent (ADR-0214). Whoever asks for a
   * workspace asks one at a time.
   */
  async reserve(
    workspaceId: string,
    subjects: readonly Subject[],
    usd: number,
    by: ActorContext,
  ): Promise<{ ok: false; reason: string } | { ok: true; release: () => void }> {
    const keyOf = (subject: Subject) =>
      [workspaceId, subject.type, idOf(workspaceId, subject)].join(" ");
    const asideFor = (subject: Subject) => this.aside.get(keyOf(subject)) ?? 0;
    const verdict = await this.checked(workspaceId, subjects, by, new Date(), asideFor);
    if (!verdict.ok) return verdict;
    const add = (more: number) => {
      for (const subject of subjects) {
        const sum = asideFor(subject) + more;
        // Adding and taking away the same amounts does not always come to exactly nothing.
        if (sum > 1e-9) this.aside.set(keyOf(subject), sum);
        else this.aside.delete(keyOf(subject));
      }
    };
    add(usd);
    let held = true;
    const release = () => {
      if (held) add(-usd);
      held = false;
    };
    return { ok: true, release };
  }

  private async checked(
    workspaceId: string,
    subjects: readonly Subject[],
    by: ActorContext,
    now: Date,
    asideFor: (subject: Subject) => number,
  ): Promise<Verdict> {
    let tightest: number | null = null;
    for (const subject of subjects) {
      const { budget, spentUsd, remainingUsd } = await this.standing(workspaceId, subject, now);
      if (!budget) continue;
      const limitUsd = Number(budget.limitUsd);
      if (spentUsd >= limitUsd) {
        await this.sayOnce("budget.exceeded", ceilingOf(budget, now), spentUsd, by, now);
        return {
          ok: false,
          reason: `${nameOf(subject)} has spent its budget ($${limitUsd.toFixed(2)})`,
          subject,
          spentUsd: Math.round(spentUsd * 1e6) / 1e6,
          limitUsd,
        };
      }
      if (spentUsd + asideFor(subject) >= limitUsd) {
        return {
          ok: false,
          reason: `what is left of ${nameOf(subject)}'s budget is set aside for answers still being written; ask again when they are done`,
          subject,
          spentUsd: Math.round(spentUsd * 1e6) / 1e6,
          limitUsd,
        };
      }
      // A warning is about the next call being close, not about this one being refused.
      const warnAt = Number(budget.warnAt);
      if (warnAt > 0 && spentUsd >= limitUsd * warnAt) {
        await this.sayOnce("budget.warning", ceilingOf(budget, now), spentUsd, by, now);
      }
      if (remainingUsd !== null) {
        tightest = tightest === null ? remainingUsd : Math.min(tightest, remainingUsd);
      }
    }
    return { ok: true, remainingUsd: tightest };
  }

  /**
   * A bot that has reached the daily cap in its own spec. That is a ceiling with no row in `budgets`,
   * counted from the bot's runs (ADR-0148), and it is said like any other: once for its day.
   */
  async capReached(cap: Ceiling, spentUsd: number, by: ActorContext): Promise<void> {
    await this.sayOnce("budget.exceeded", cap, spentUsd, by, new Date());
  }

  /**
   * Says it on the bus unless it has been said since the ceiling began to count. Every call past the
   * line asks, and only the first is news.
   */
  private async sayOnce(
    event: "budget.warning" | "budget.exceeded",
    ceiling: Ceiling,
    spentUsd: number,
    by: ActorContext,
    now: Date,
  ): Promise<void> {
    const { since, ...names } = ceiling;
    const { workspaceId, subjectType, subjectId, limitUsd } = names;
    const key = [event, workspaceId, subjectType, subjectId, limitUsd].join(" ");
    const last = this.said.get(key);
    if (last && last >= since) return;
    // Taken before anything is waited for, so that calls that arrive together do not all say it.
    this.said.set(key, now);
    try {
      const before = await lastBudgetEvent(this.db, event, ceiling);
      if (before) {
        this.said.set(key, before);
        return;
      }
      await this.deps.bus.publish(
        event,
        { ...names, spentUsd: Math.round(spentUsd * 1e6) / 1e6 },
        { ...by, topics: [`ws:${workspaceId}`] },
      );
    } catch (error) {
      this.said.delete(key);
      throw error;
    }
  }
}
