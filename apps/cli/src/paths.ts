import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Laptop-mode layout under the data dir (default ~/.perch): data/ (PGlite), files/, master.key. */
export function expandHome(path: string): string {
  return path.startsWith("~") ? `${homedir()}${path.slice(1)}` : path;
}

export function dataDirFrom(flag: string | undefined): string {
  return resolve(expandHome(flag ?? process.env.PERCH_DATA_DIR ?? "~/.perch"));
}

/**
 * Where Perch listens in the one-container image (ADR-0195). Not `perch dev`'s 3000: a project's dev
 * server runs in there too, and 3000 is what most of them want ("PERC" on a phone's keys).
 */
export const CONTAINER_PORT = 7372;

/** And where its path-mode previews are, on an origin of their own (ADR-0197): the image's other port. */
export const CONTAINER_PREVIEW_PORT = 7373;

export function laptopLayout(dataDir: string) {
  return {
    dataDir,
    pglite: join(dataDir, "data"),
    files: join(dataDir, "files"),
    projects: join(dataDir, "projects"),
    masterKey: join(dataDir, "master.key"),
    databaseUrl: `pglite://${join(dataDir, "data")}`,
  };
}

/**
 * Where the built web app lives: PERCH_WEB_DIST, the source tree (apps/web/dist), or `web/` next to
 * the bundled npm script. The compiled binary embeds the app instead (web-assets.gen.ts, ADR-0060).
 */
export function webDistDir(): string {
  const inCheckout = resolve(import.meta.dir, "..", "..", "web", "dist");
  // The npm package's own first: two directories up from it is the project it is installed in.
  const candidates = [
    process.env.PERCH_WEB_DIST,
    resolve(import.meta.dir, "web"),
    inCheckout,
  ].filter((c): c is string => typeof c === "string" && c.length > 0);
  return candidates.find((c) => existsSync(join(c, "index.html"))) ?? inCheckout;
}
