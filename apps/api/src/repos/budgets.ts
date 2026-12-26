/**
 * budgets (task 4.2): the ceiling a workspace sets for itself, for a person, or for a bot.
 */
import type { Budget, BudgetPeriod, BudgetSubject, Db } from "@perch/db";
import { schema } from "@perch/db";
import { and, asc, eq, gte, sql } from "drizzle-orm";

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

/**
 * Whether the workspace has been told this about a budget since a moment. The audit log is where
 * every event ends up, so it is what remembers across a restart.
 */
export async function budgetEventSince(
  db: Db,
  action: "budget.warning" | "budget.exceeded",
  budget: Budget,
  since: Date,
): Promise<boolean> {
  const [row] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.workspaceId, budget.workspaceId),
        gte(auditLog.ts, since),
        eq(auditLog.action, action),
        sql`${auditLog.details}->>'subjectType' = ${budget.subjectType}`,
        sql`${auditLog.details}->>'subjectId' = ${budget.subjectId}`,
        // A bot's own daily cap is another ceiling on the same bot, and says so with its own limit.
        sql`(${auditLog.details}->>'limitUsd')::numeric = ${budget.limitUsd}::numeric`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function deleteBudget(db: Db, workspaceId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(budgets)
    .where(and(eq(budgets.workspaceId, workspaceId), eq(budgets.id, id)))
    .returning();
  return rows.length > 0;
}
