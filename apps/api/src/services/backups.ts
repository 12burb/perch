/**
 * Backups you can trust (task 4.4; spec §7.1 `/api/admin/backup`, §10's Phase 4 line).
 *
 * A backup is a directory: the database as a gzipped JSON-lines dump (`@perch/db`'s logical
 * format, so a laptop's backup restores into Postgres and back), the files directory beside it,
 * the vault key or its fingerprint, and a manifest that says what is in there. Project volumes are
 * added by the supervisor, which is the process that can see them — the api never mounts them, and
 * never mounts the Docker socket (spec §1.6).
 *
 * The directory is the record. There is no backups table: what exists on disk is what can be
 * restored, and a row claiming otherwise would be a second source of truth about the one thing
 * that has to be true when everything else is gone.
 *
 * `perch backup` writes this same format, with the PGlite data directory as one more file beside
 * the dump, so either kind of instance restores the other's backups (ADR-0175).
 */
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { Bus } from "@perch/bus";
import {
  createDb,
  type DbHandle,
  databaseIsEmpty,
  dumpGzipped,
  errorText,
  linesOf,
  type RestoreResult,
  restoreDatabase,
} from "@perch/db";
import type { Logger } from "pino";
import { z } from "zod";
import type { ActorContext } from "../auth/authorize.ts";
import { loadEnv } from "../env.ts";
import { PerchError } from "../errors.ts";
import { createLogger } from "../logging.ts";

export const BACKUPS_QUEUE = "backups";
/** The schedule's identity in the jobs table; scheduling it again moves it rather than adding one. */
export const NIGHTLY_KEY = "backup:nightly";

export const BACKUP_FORMAT = "perch-instance-backup";
export const BACKUP_VERSION = 1;
/** The dump's name inside a backup directory, whichever writer made it. */
export const DUMP_FILE = "database.jsonl.gz";

/**
 * A name inside the backup directory: no separators, no `..`, nothing hidden. A manifest is read
 * from wherever a backup came from, and a restore copies what it names; a name that climbed out of
 * the directory would copy some other directory into the files store (ADR-0175).
 */
const inside = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const count = z.number().int().nonnegative();

const manifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.literal(BACKUP_VERSION),
  createdAt: z.string(),
  perchVersion: z.string(),
  mode: z.enum(["laptop", "team"]),
  driver: z.enum(["postgres", "pglite"]),
  /** `migrations` is the schema the rows were read at (absent on backups from before it was kept). */
  database: z.object({
    file: inside,
    tables: count,
    rows: count,
    bytes: count,
    migrations: count.optional(),
  }),
  files: z.object({ dir: inside, count, bytes: count }),
  /**
   * The vault key. `included` writes it into the backup, which makes the backup as sensitive as
   * the instance; the fingerprint is always there, so a restore can tell whether the key it has is
   * the key these rows were encrypted with. Empty when the backup does not say.
   */
  masterKey: z.object({ included: z.boolean(), fingerprint: z.string() }),
  /** Written by the supervisor when it has taken the project volumes (see `projects.json`). */
  projects: z.object({ file: inside, bytes: count, projects: count }).nullable().optional(),
  /** Laptop backups: PGlite's own data directory as a tarball, the exact copy `perch restore` prefers. */
  pglite: inside.optional(),
});

export type BackupManifest = z.infer<typeof manifestSchema>;

/** What `perch backup` wrote before it wrote the format above (versions 1 and 2). */
const laptopManifestSchema = z.object({
  format: z.literal("perch-backup"),
  version: z.union([z.literal(1), z.literal(2)]),
  createdAt: z.string(),
  pglite: inside,
  database: z.object({ file: inside, tables: count, rows: count }).optional(),
  files: z.boolean(),
  masterKey: z.boolean(),
});

export type BackupSummary = {
  /** The directory's name, which is also its id: `perch-2026-09-16T03-00-00Z`. */
  id: string;
  path: string;
  createdAt: string;
  bytes: number;
  manifest: BackupManifest;
};

export type BackupsDeps = {
  env: {
    mode: "laptop" | "team";
    filesDir: string;
    masterKey: string;
    backup: { dir: string | undefined; cron: string; keep: number; includeKey: boolean };
  };
  db: DbHandle;
  /** Says that one was taken. Not there while one is being restored: the instance is not up. */
  bus?: Bus;
  log: Logger;
  version: { version: string };
  /**
   * Asks whoever can see the project volumes to add them (the supervisor, through the queue). Not
   * set in laptop mode, where the projects are the runner's own directories and go with the files.
   */
  requestVolumes?: (dir: string) => Promise<unknown>;
  now?: () => Date;
};

/** Enough of the key to recognise it, and nothing like enough to use it. */
export function fingerprintKey(masterKey: string): string {
  return new Bun.CryptoHasher("sha256").update(`perch-key:${masterKey}`).digest("hex").slice(0, 16);
}

/** `perch-2026-09-16T03-00-00Z`: sortable, and a legal directory name on every platform. */
export function backupId(at: Date): string {
  return `perch-${at
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/:/g, "-")}`;
}

/**
 * A backup is written under this name and gets its own when it is whole, so one that was cut off can
 * be told from one that can be restored, whatever is in it.
 */
const PARTIAL = ".partial";
/** What a backup's directory is called, with the time it was begun at. */
const NAMED = /^perch-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z(\.partial)?$/;
/** Longer than any backup takes: one that began before this and is not whole never will be. */
const CUT_OFF_AFTER_MS = 24 * 60 * 60_000;

/** What a restore copies the files into, inside their directory, before the database is loaded. */
const STAGING = ".perch-restore";

/** Moves every file under `from` to the same place under `to`, over the one that is there. */
function moveInto(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const [source, place] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) moveInto(source, place);
    else renameSync(source, place);
  }
}

/** How many files, and how many bytes, are at `path` (a file or a directory tree). */
export function sizeOf(path: string): { count: number; bytes: number } {
  if (!existsSync(path)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        count += 1;
        bytes += statSync(full).size;
      }
    }
  };
  const stat = statSync(path);
  if (stat.isFile()) return { count: 1, bytes: stat.size };
  walk(path);
  return { count, bytes };
}

/** What an older `perch backup` wrote, read as the one format; null when it is not one. */
function fromLaptopManifest(dir: string, raw: unknown): BackupManifest | null {
  const parsed = laptopManifestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const old = parsed.data;
  if (!old.database) {
    throw new Error(
      `${dir} was taken before backups carried a portable dump; only \`perch restore\` can load it`,
    );
  }
  const keyPath = join(dir, "master.key");
  const included = old.masterKey && existsSync(keyPath);
  const files = old.files ? sizeOf(join(dir, "files")) : { count: 0, bytes: 0 };
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: old.createdAt,
    perchVersion: "unknown",
    mode: "laptop",
    driver: "pglite",
    database: { ...old.database, bytes: sizeOf(join(dir, old.database.file)).bytes },
    files: { dir: "files", ...files },
    // Those backups carried the key itself or nothing: its fingerprint, or no claim at all.
    masterKey: {
      included,
      fingerprint: included ? fingerprintKey(readFileSync(keyPath, "utf8").trim()) : "",
    },
    projects: null,
    pglite: old.pglite,
  };
}

export function readManifest(dir: string): BackupManifest {
  let text: string;
  try {
    text = readFileSync(join(dir, "manifest.json"), "utf8");
  } catch (error) {
    // Only its owner may read a backup, and one that was copied here is whoever's copied it.
    if ((error as { code?: unknown }).code === "EACCES") {
      throw new Error(
        `${dir} is not uid ${process.getuid?.()}'s to read; chown it (docs/backups.md)`,
      );
    }
    throw new Error(`${dir} is not a Perch backup (no manifest.json)`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${dir} is not a Perch backup (manifest.json is not JSON)`);
  }
  const laptop = fromLaptopManifest(dir, raw);
  if (laptop) return laptop;
  const version = (raw as { format?: unknown; version?: unknown } | null)?.version;
  if (
    (raw as { format?: unknown } | null)?.format === BACKUP_FORMAT &&
    version !== BACKUP_VERSION
  ) {
    throw new Error(`this Perch reads backup version ${BACKUP_VERSION}, not ${String(version)}`);
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${dir} is not a Perch backup`);
  return parsed.data;
}

export class BackupsService {
  constructor(private readonly deps: BackupsDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Where backups go, or nothing when this instance takes none on its own. */
  get root(): string | undefined {
    return this.deps.env.backup.dir;
  }

  private rootOr(dir?: string): string {
    const root = dir ?? this.root;
    if (!root) {
      throw new PerchError(
        "conflict",
        "this instance takes no backups: set PERCH_BACKUP_DIR to a directory it can write to",
        {},
        409,
      );
    }
    return root;
  }

  /**
   * Takes a backup now. The database goes first and in one transaction, so the dump is one moment
   * rather than a smear; the files are copied after it, which is the right order — a file row that
   * points at a file that has not been copied yet is a broken thumbnail, while a file with no row
   * is nothing at all.
   */
  async create(
    options: { dir?: string; keep?: number; by?: ActorContext } = {},
  ): Promise<BackupSummary> {
    const root = this.rootOr(options.dir);
    const at = this.now();
    const id = backupId(at);
    const whole = join(root, id);
    if (existsSync(whole)) throw new Error(`${whole} already exists`);
    this.removeCutOff(root, at);
    const dir = `${whole}${PARTIAL}`;
    // Everything in here is as sensitive as the instance: only its owner reads it.
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    let summary: BackupSummary;
    try {
      const counts = await dumpGzipped(
        this.deps.db.db,
        createWriteStream(join(dir, DUMP_FILE), { mode: 0o600 }),
      );

      const files = sizeOf(this.deps.env.filesDir);
      if (files.count > 0) {
        await cp(this.deps.env.filesDir, join(dir, "files"), { recursive: true });
      }

      const fingerprint = fingerprintKey(this.deps.env.masterKey);
      if (this.deps.env.backup.includeKey) {
        writeFileSync(join(dir, "master.key"), `${this.deps.env.masterKey}\n`, { mode: 0o600 });
      }

      const manifest: BackupManifest = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        createdAt: at.toISOString(),
        perchVersion: this.deps.version.version,
        mode: this.deps.env.mode,
        driver: this.deps.db.driver,
        database: {
          file: DUMP_FILE,
          tables: counts.tables,
          rows: counts.rows,
          bytes: sizeOf(join(dir, DUMP_FILE)).bytes,
          migrations: counts.migrations,
        },
        files: { dir: "files", count: files.count, bytes: files.bytes },
        masterKey: { included: this.deps.env.backup.includeKey, fingerprint },
        projects: null,
      };
      writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      renameSync(dir, whole);
      // The project volumes are the supervisor's to add, and it writes its own line in the
      // manifest when it has: a backup is complete when that line is there.
      await this.deps.requestVolumes?.(whole);
      this.deps.log.info({ backup: id, rows: counts.rows, files: files.count }, "took a backup");
      summary = {
        id,
        path: whole,
        createdAt: manifest.createdAt,
        bytes: sizeOf(whole).bytes,
        manifest,
      };
    } catch (error) {
      // A half-written backup is worse than none: it would be the one restored from.
      for (const half of [dir, whole]) rmSync(half, { recursive: true, force: true });
      throw error;
    }
    await this.deps.bus?.publish(
      "backup.created",
      {
        backup: id,
        rows: summary.manifest.database.rows,
        masterKeyIncluded: summary.manifest.masterKey.included,
      },
      options.by ?? { actor: { type: "system" } },
    );
    // Outside the try: the backup above is complete, and an older one that will not go away is
    // no reason to delete it (ADR-0175).
    try {
      this.prune(options.keep ?? this.deps.env.backup.keep, root);
    } catch (error) {
      this.deps.log.warn({ err: error, backup: id }, "could not remove an older backup");
    }
    return summary;
  }

  /**
   * Removes what a killed process left of a backup (the `catch` above never ran): one that is still
   * under its unfinished name, or from before there was one, has no manifest. One begun within the
   * last day may be somebody's who is taking it now.
   */
  private removeCutOff(root: string, now: Date): void {
    if (!existsSync(root)) return;
    const removed: string[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const [, day, hour, minute, second, partial] = NAMED.exec(entry.name) ?? [];
      if (!entry.isDirectory() || day === undefined) continue;
      const begun = Date.parse(`${day}T${hour}:${minute}:${second}Z`);
      if (!(now.getTime() - begun > CUT_OFF_AFTER_MS)) continue;
      const path = join(root, entry.name);
      if (!partial && existsSync(join(path, "manifest.json"))) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(entry.name);
    }
    if (removed.length > 0) this.deps.log.warn({ removed }, "removed backups that were cut off");
  }

  /** What is on disk, newest first. A directory without a readable manifest is not a backup. */
  list(dir?: string): BackupSummary[] {
    const root = dir ?? this.root;
    if (!root || !existsSync(root)) return [];
    const found: BackupSummary[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.endsWith(PARTIAL)) continue;
      const path = join(root, entry.name);
      try {
        const manifest = readManifest(path);
        found.push({
          id: entry.name,
          path,
          createdAt: manifest.createdAt,
          bytes: sizeOf(path).bytes,
          manifest,
        });
      } catch {
        this.deps.log.warn({ path }, "a directory beside the backups is not one");
      }
    }
    return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Keeps the newest `keep` and removes the rest; returns what went. */
  prune(keep: number, dir?: string): string[] {
    const removed: string[] = [];
    for (const backup of this.list(dir).slice(Math.max(1, keep))) {
      rmSync(backup.path, { recursive: true, force: true });
      removed.push(backup.id);
    }
    if (removed.length > 0) this.deps.log.info({ removed }, "pruned older backups");
    return removed;
  }

  /**
   * Loads a backup into this instance: all that is in it, or an error before anything is written. The
   * database must be empty, because a restore on top of live rows is a merge nobody asked for. The
   * projects' files are on a volume only the supervisor has (spec §1.6), so a backup that holds
   * some is refused until the caller says that `restore-projects` has them. A backup from an older
   * Perch needs a database no migration has run on (see `restoreDatabase`), which is what the
   * `restore` entrypoint gives it by running before boot.
   *
   * The key is checked, not replaced: a running instance already booted with one, and quietly
   * decrypting nothing would look like an empty vault rather than the wrong key. `keyMatches` is
   * null when the backup does not say which key it was taken with.
   */
  async restore(
    dir: string,
    options: { withoutProjects?: boolean } = {},
  ): Promise<
    RestoreResult & {
      files: number;
      keyMatches: boolean | null;
      /** Projects whose files are in the backup and were left to the supervisor. */
      projectsLeft: number;
    }
  > {
    const manifest = readManifest(dir);
    if (!(await databaseIsEmpty(this.deps.db.db))) {
      throw PerchError.conflict(
        "this instance already has data, and a restore is not a merge: make an empty database and restore into that (docs/backups.md)",
      );
    }
    const dump = join(dir, manifest.database.file);
    if (!existsSync(dump)) throw new Error(`${dir} has no ${manifest.database.file}`);
    if (manifest.files.count > 0 && !existsSync(join(dir, manifest.files.dir))) {
      throw new Error(
        `${dir} says it has ${manifest.files.count} files and has no ${manifest.files.dir} directory`,
      );
    }
    const projects = manifest.projects?.projects ?? 0;
    if (projects > 0 && !options.withoutProjects) {
      throw PerchError.conflict(
        [
          `this backup holds the files of ${projects} projects, which the supervisor puts back:`,
          `  docker compose run --rm supervisor restore-projects ${dir}`,
          "Do that first, then run this again with --without-projects.",
        ].join("\n"),
        { projects },
      );
    }
    // The files are copied into their directory first and moved to their places last: a disk that is
    // full, or a file that cannot be read, is found out with nothing in the database. They are added to
    // what is there, which can be a live instance's when the database is one beside it.
    const { filesDir } = this.deps.env;
    const from = join(dir, manifest.files.dir);
    const staging = join(filesDir, STAGING);
    let counts: RestoreResult;
    try {
      rmSync(staging, { recursive: true, force: true });
      if (existsSync(from)) await cp(from, staging, { recursive: true });
      const stream = Readable.toWeb(
        createReadStream(dump).pipe(createGunzip()),
      ) as ReadableStream<Uint8Array>;
      counts = await restoreDatabase(this.deps.db, linesOf(stream));
      if (existsSync(staging)) moveInto(staging, filesDir);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    const files = existsSync(from) ? sizeOf(filesDir).count : 0;
    const keyMatches = manifest.masterKey.fingerprint
      ? manifest.masterKey.fingerprint === fingerprintKey(this.deps.env.masterKey)
      : null;
    if (keyMatches === false) {
      this.deps.log.warn(
        { backup: manifest.createdAt },
        "restored rows were encrypted with a different master key; the api does not start on it",
      );
    }
    this.deps.log.info(
      { rows: counts.rows, files, keyMatches, schema: counts.schema },
      "restored a backup",
    );
    return { ...counts, files, keyMatches, projectsLeft: projects };
  }
}

/** What a backup says of the projects' files, for whoever has just taken or restored one. */
export function projectsLine(manifest: BackupManifest): string {
  const projects = manifest.projects;
  if (projects && projects.projects > 0) {
    return `projects: the files of ${projects.projects} are in ${projects.file}; restore-projects puts them back`;
  }
  if (projects) return "projects: there were none with files";
  return manifest.mode === "laptop"
    ? "projects: their files are not in this backup; copy the projects directory yourself"
    : "projects: their files are not in this backup; the supervisor had not added them";
}

/**
 * `bun apps/api/src/index.ts restore <dir> [--without-projects]`: runs before boot, so a database nothing has
 * migrated stays that way until the backup says which schema its rows were written at; they load
 * at that schema and migrate forward, as they would have in an upgrade (ADR-0175). Returns the
 * process's exit code.
 */
export async function restoreEntrypoint(argv: string[]): Promise<number> {
  const [dir, ...more] = argv.filter((one) => !one.startsWith("--"));
  const flags = argv.filter((one) => one.startsWith("--"));
  if (!dir || more.length > 0 || flags.some((one) => one !== "--without-projects")) {
    console.error("usage: restore <backup-dir> [--without-projects]   (into an empty database)");
    return 2;
  }
  const env = loadEnv();
  const log = createLogger({ level: env.logLevel, pretty: env.logPretty });
  const db = await createDb({ url: env.databaseUrl });
  try {
    // A restore writes no manifest, so the version it would record is never read.
    const service = new BackupsService({ env, db, log, version: { version: "restore" } });
    const result = await service.restore(dir, { withoutProjects: flags.length > 0 });
    console.log(`restored ${result.rows} rows and ${result.files} files from ${dir}`);
    console.log(`  ${projectsLine(readManifest(dir))}`);
    if (result.schema.backup < result.schema.current) {
      console.log(
        `  loaded at schema ${result.schema.backup}, the one it was taken at, and migrated to ${result.schema.current}`,
      );
    }
    if (result.keyMatches === false) {
      console.error(
        "warning: this instance's PERCH_MASTER_KEY is not the one these rows were encrypted with; the api starts only with that key, or once with PERCH_MASTER_KEY_LOST=on",
      );
    } else if (result.keyMatches === null) {
      console.error(
        "note: this backup does not record which master key it was taken with; credentials decrypt only with that key",
      );
    }
    return 0;
  } catch (error) {
    console.error(errorText(error));
    return 1;
  } finally {
    await db.close();
  }
}
