/** races and race_entrants (spec §5.7; task 3.16). */
import type {
  Db,
  EntrantState,
  NewRace,
  NewRaceEntrant,
  Race,
  RaceEntrant,
  RaceState,
} from "@perch/db";
import { schema } from "@perch/db";
import { and, asc, desc, eq, exists, gt, inArray, notInArray, or } from "drizzle-orm";
import { storable } from "./storable.ts";

const { races, raceEntrants } = schema;

export async function insertRace(db: Db, values: NewRace): Promise<Race> {
  const [row] = await db.insert(races).values(values).returning();
  if (!row) throw new Error("race insert returned no row");
  return row;
}

export async function insertEntrant(db: Db, values: NewRaceEntrant): Promise<RaceEntrant> {
  const [row] = await db.insert(raceEntrants).values(values).returning();
  if (!row) throw new Error("race entrant insert returned no row");
  return row;
}

export async function getRace(db: Db, id: string): Promise<Race | null> {
  const [row] = await db.select().from(races).where(eq(races.id, id)).limit(1);
  return row ?? null;
}

export async function getEntrant(db: Db, id: string): Promise<RaceEntrant | null> {
  const [row] = await db.select().from(raceEntrants).where(eq(raceEntrants.id, id)).limit(1);
  return row ?? null;
}

/** The entrants of a race, in the order they were entered. */
export function listEntrants(db: Db, raceId: string): Promise<RaceEntrant[]> {
  return db
    .select()
    .from(raceEntrants)
    .where(eq(raceEntrants.raceId, raceId))
    .orderBy(asc(raceEntrants.createdAt));
}

/** The entrant a session belongs to, which is how a race hears that one of them finished. */
export async function entrantForSession(db: Db, sessionId: string): Promise<RaceEntrant | null> {
  const [row] = await db
    .select()
    .from(raceEntrants)
    .where(eq(raceEntrants.sessionId, sessionId))
    .limit(1);
  return row ?? null;
}

/**
 * The one transition from running to decided: only the caller whose update finds the race still
 * running gets the row back, so two entrants finishing together cannot both decide it (ADR-0165).
 */
export async function claimDecision(
  db: Db,
  id: string,
  patch: Partial<Omit<NewRace, "id" | "workspaceId" | "projectId" | "state">>,
): Promise<Race | null> {
  const [row] = await db
    .update(races)
    .set({ ...patch, state: "decided", updatedAt: new Date() })
    .where(and(eq(races.id, id), eq(races.state, "running")))
    .returning();
  return row ?? null;
}

/** The other way a race ends: nobody won. The same rule, so it is never both. */
export async function claimCancel(db: Db, id: string): Promise<Race | null> {
  const [row] = await db
    .update(races)
    .set({ state: "cancelled", updatedAt: new Date() })
    .where(and(eq(races.id, id), eq(races.state, "running")))
    .returning();
  return row ?? null;
}

/** A decision taken back, because the winner could not be queued: the race is as it was before. */
export async function reopenRace(db: Db, id: string): Promise<Race | null> {
  const [row] = await db
    .update(races)
    .set({
      state: "running",
      winnerId: null,
      decidedBy: null,
      decidedByUserId: null,
      decidedAt: null,
      updatedAt: new Date(),
    })
    .where(and(eq(races.id, id), eq(races.state, "decided")))
    .returning();
  return row ?? null;
}

export async function updateRace(
  db: Db,
  id: string,
  patch: Partial<Omit<NewRace, "id" | "workspaceId" | "projectId">>,
): Promise<Race | null> {
  const [row] = await db
    .update(races)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(races.id, id))
    .returning();
  return row ?? null;
}

export async function updateEntrant(
  db: Db,
  id: string,
  patch: Partial<Omit<NewRaceEntrant, "id" | "raceId">>,
): Promise<RaceEntrant | null> {
  const [row] = await db
    .update(raceEntrants)
    .set({ ...storable(patch), updatedAt: new Date() })
    .where(eq(raceEntrants.id, id))
    .returning();
  return row ?? null;
}

/**
 * What an entrant came to, written only while it is still running: measuring takes as long as the
 * project's checks do, and a race decided or called off meanwhile has said what became of it.
 */
export async function finishEntrant(
  db: Db,
  id: string,
  patch: Partial<Omit<NewRaceEntrant, "id" | "raceId">>,
): Promise<RaceEntrant | null> {
  const [row] = await db
    .update(raceEntrants)
    .set({ ...storable(patch), updatedAt: new Date() })
    .where(and(eq(raceEntrants.id, id), eq(raceEntrants.state, "running")))
    .returning();
  return row ?? null;
}

/** How long after it was made a decision that was cut short is still carried out. */
const DECISION_STANDS_MS = 24 * 60 * 60_000;

/**
 * The races something is still to be done for: every one that is running, and every one decided
 * lately whose entrants were not all told what became of them.
 */
export function unsettledRaces(db: Db): Promise<Race[]> {
  const untold = db
    .select({ id: raceEntrants.id })
    .from(raceEntrants)
    .where(
      and(eq(raceEntrants.raceId, races.id), notInArray(raceEntrants.state, ["won", "discarded"])),
    );
  const lately = gt(races.decidedAt, new Date(Date.now() - DECISION_STANDS_MS));
  return db
    .select()
    .from(races)
    .where(or(eq(races.state, "running"), and(eq(races.state, "decided"), lately, exists(untold))))
    .orderBy(asc(races.createdAt));
}

/** Races on a project, newest first. */
export function listRaces(db: Db, projectId: string, states?: readonly RaceState[]) {
  const where = [eq(races.projectId, projectId)];
  if (states?.length) where.push(inArray(races.state, [...states]));
  return db
    .select()
    .from(races)
    .where(and(...where))
    .orderBy(desc(races.createdAt))
    .limit(50);
}

/** True while any entrant is still working. */
export async function anyRunning(db: Db, raceId: string): Promise<boolean> {
  const rows = await db
    .select({ state: raceEntrants.state })
    .from(raceEntrants)
    .where(eq(raceEntrants.raceId, raceId));
  return rows.some((row) => (row.state as EntrantState) === "running");
}
