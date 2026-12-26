/**
 * How every Perch binary is compiled (ADR-0200). A program made with `bun build --compile` still
 * behaves like Bun where it is started: it runs the `preload` of that folder's bunfig.toml and loads
 * its .env. `perch dev` is started in a cloned repository as often as not, so the repository's code
 * would run inside the process that holds the master key, and its .env would be Perch's settings and
 * every session's environment. A binary takes its settings from flags and the environment only. The
 * last two are off by default in the pinned Bun; they are named so that a new default is not news.
 */
export const COMPILE = [
  "--compile",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  "--no-compile-autoload-tsconfig",
  "--no-compile-autoload-package-json",
] as const;
