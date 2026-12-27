/**
 * budgets (task 4.2): the ceiling a workspace sets for itself, for a person, or for a bot.
 */
import type { Budget, BudgetPeriod, BudgetSubject, Db } from "@perch/db";
import { schema } from "@perch/db";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { newestAudit } from "./audit.ts";

const { auditLog, budgets } = schema;

export async function setBudget(
  db: Db,
  input: {
    workspaceId: string;
    subjectType: BudgetSubject;
    subjectId: string;
    limitUsd: number;
    period: BudgetPeriod;
    warnAt: number;
  },
): Promise<Budget> {
  const values = {
    workspaceId: input.workspaceId,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    limitUsd: input.limitUsd.toFixed(6),
    period: input.period,
    warnAt: input.warnAt.toFixed(3),
  };
  const [row] = await db
    .insert(budgets)
    .values(values)
    .onConflictDoUpdate({
      target: [budgets.workspaceId, budgets.subjectType, budgets.subjectId],
      set: {
        limitUsd: values.limitUsd,
        period: values.period,
        warnAt: values.warnAt,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("the budget was not written");
  return row;
}

export async function listBudgets(db: Db, workspaceId: string): Promise<Budget[]> {
  return db
    .select()
    .from(budgets)
    .where(eq(budgets.workspaceId, workspaceId))
    .orderBy(asc(budgets.subjectType), asc(budgets.createdAt));
}

/** The budget for one subject, or null. A workspace's own has no subject id. */
export async function budgetFor(
  db: Db,
  workspaceId: string,
  subject: { type: BudgetSubject; id: string },
): Promise<Budget | null> {
  const [row] = await db
    .select()
    .from(budgets)
    .where(
      and(
        eq(budgets.workspaceId, workspaceId),
        eq(budgets.subjectType, subject.type),
        eq(budgets.subjectId, subject.id),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Who may spend how much, and since when it is counted: what a warning or a stop is about. */
export type Ceiling = {
  workspaceId: string;
  subjectType: BudgetSubject;
  subjectId: string;
  limitUsd: number;
  since: Date;
};

/**
 * When the workspace was last told this about a ceiling, or null when it has not been since that
 * began to count. The audit log is where every event ends up, so it is what remembers across a
 * restart.
 */
export async function lastBudgetEvent(
  db: Db,
  action: "budget.warning" | "budget.exceeded",
  ceiling: Ceiling,
): Promise<Date | null> {
  const [row] = await db
    .select({ ts: auditLog.ts })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.workspaceId, ceiling.workspaceId),
        gte(auditLog.ts, ceiling.since),
        eq(auditLog.action, action),
        sql`${auditLog.details}->>'subjectType' = ${ceiling.subjectType}`,
        sql`${auditLog.details}->>'subjectId' = ${ceiling.subjectId}`,
        // A bot can have two, a budget and the daily cap in its own spec, each with its own limit.
        sql`(${auditLog.details}->>'limitUsd')::numeric = ${String(ceiling.limitUsd)}::numeric`,
      ),
    )
    .orderBy(newestAudit)
    .limit(1);
  return row?.ts ?? null;
}

export async function deleteBudget(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<Budget | null> {
  const [row] = await db
    .delete(budgets)
    .where(and(eq(budgets.workspaceId, workspaceId), eq(budgets.id, id)))
    .returning();
  return row ?? null;
}
