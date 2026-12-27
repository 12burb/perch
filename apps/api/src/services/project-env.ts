/**
 * A project's environment (spec §5.7 "encrypted per-project env; injected into runner, previews,
 * sessions; never into a model context"; task 2.13).
 *
 * A value goes in once and never comes back out to a client: the api answers with the keys and
 * where they came from, and the values themselves only ever leave this process on their way into a
 * runner. The vault seals each one under its own project and key, so a row lifted from the database
 * will not open anywhere else (AGENTS.md §1.6).
 */
import type { Db, Project, ProjectEnvRow, ProjectEnvSource } from "@perch/db";
import { type Redaction, type ReservedEnv, reservedEnv, withoutReservedEnv } from "@perch/policy";
import type { Vault } from "@perch/vault";
import { PerchError } from "../errors.ts";
import { deleteEnvRows, listEnvRows, upsertEnvRow } from "../repos/project-env.ts";

export type ProjectEnvDeps = { db: Db; vault: Vault };

/** What an environment variable may be called: what a shell will actually pass on. */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Sealed under its project and its key: a ciphertext moved to another row will not open. */
function aad(projectId: string, key: string): string {
  return `project-env:${projectId}:${key}`;
}

export type EnvEntry = { key: string; source: ProjectEnvSource; updatedAt: Date };

/** The keys a project has, and nothing else: values never come back over the wire. */
export async function listEnv(deps: ProjectEnvDeps, project: Project): Promise<EnvEntry[]> {
  const rows = await listEnvRows(deps.db, project.id);
  return rows.map((row) => ({ key: row.key, source: row.source, updatedAt: row.updatedAt }));
}

/** Why a project may not set a name, in the words of whoever tried to. */
const RESERVED: Record<ReservedEnv, string> = {
  endpoint: "it says where a model provider is, and a session may carry somebody's own key there",
  agent: "it sets up an agent CLI, which may be signed in as somebody",
  network: "it says how programs reach the network and whom they trust there",
  loader: "it decides what programs load, run or write to as they start",
};

/**
 * Refuses names a project's environment cannot carry, before anything is written. Every member may
 * set a project's variables and everybody's sessions get them, so one that would decide where the
 * next person's credential goes is nobody's to set (ADR-0196).
 */
export function checkEnv(vars: readonly { key: string; value: string }[]): void {
  for (const one of vars) {
    if (!ENV_KEY.test(one.key)) {
      throw PerchError.validation(`${one.key} is not a name an environment can carry`);
    }
    // No system starts a program with one, so a value like that would stop every session, terminal
    // and preview of the project. The name is what to say: nobody can read a value back.
    if (one.value.includes("\0")) {
      throw PerchError.validation(
        `the value of ${one.key} has a zero byte in it, which no environment can carry; encode it, as base64 for one`,
        { key: one.key },
      );
    }
  }
  const reserved = vars.flatMap(({ key }) => {
    const why = reservedEnv(key);
    return why ? [{ key, why }] : [];
  });
  if (reserved.length === 0) return;
  const said = reserved.map(({ key, why }) => `${key} (${RESERVED[why]})`).join("; ");
  throw PerchError.validation(
    `a project cannot set ${said}. A command that needs one can set it for itself in .perch/project.json, and you can set it for your own terminals in your shell's profile.`,
    { reserved: reserved.map(({ key }) => key) },
  );
}

export async function setEnv(
  deps: ProjectEnvDeps,
  project: Project,
  vars: readonly { key: string; value: string; source?: ProjectEnvSource | undefined }[],
): Promise<EnvEntry[]> {
  checkEnv(vars);
  for (const one of vars) {
    const ciphertext = await deps.vault.encrypt(one.value, aad(project.id, one.key));
    await upsertEnvRow(deps.db, {
      projectId: project.id,
      key: one.key,
      ciphertext,
      ...(one.source ? { source: one.source } : {}),
    });
  }
  return listEnv(deps, project);
}

export async function removeEnv(
  deps: ProjectEnvDeps,
  project: Project,
  keys: readonly string[],
): Promise<number> {
  return deleteEnvRows(deps.db, project.id, [...keys]);
}

/**
 * The values themselves, for the one thing they are for: putting them in front of a process on a
 * runner. Nothing that answers a client calls this.
 */
export async function envFor(
  deps: ProjectEnvDeps,
  project: Project,
): Promise<Record<string, string>> {
  const rows = await listEnvRows(deps.db, project.id);
  const env: Record<string, string> = {};
  for (const row of rows) {
    const value = await open(deps, row);
    // From before `checkEnv` refused them: left in, no process with this environment would start.
    if (!value.includes("\0")) env[row.key] = value;
  }
  return env;
}

/**
 * The same, for a process with somebody's credential in reach: a session, whose engine holds a
 * provider key or a CLI's login, and a shell, which is in the home where people sign those CLIs in.
 * New rows cannot have a reserved name; this is for the ones stored before that (ADR-0196).
 */
export async function envBesideCredentials(
  deps: ProjectEnvDeps,
  project: Project,
): Promise<Record<string, string>> {
  return withoutReservedEnv(await envFor(deps, project));
}

/** The same values, as things to take out of anything written down (task 2.13). */
export async function secretsOf(deps: ProjectEnvDeps, project: Project): Promise<Redaction[]> {
  const env = await envFor(deps, project);
  return Object.entries(env).map(([key, value]) => ({ key, value }));
}

async function open(deps: ProjectEnvDeps, row: ProjectEnvRow): Promise<string> {
  try {
    return await deps.vault.decryptString(row.ciphertext, aad(row.projectId, row.key));
  } catch {
    // A value this instance cannot open is a value it does not have: never a broken session.
    return "";
  }
}
