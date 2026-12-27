/**
 * How the supervisor says that it is well (ADR-0205). It serves nothing, so the health check its image
 * has for the api says nothing about it: it touches a file after every look at the containers that went
 * well, and the compose file's check asks how old that is.
 */

/** Where the compose file looks (deploy/docker-compose.yml). */
export const ALIVE_FILE = "/tmp/perch-supervisor-alive";

/** Never throws: a file that cannot be written shows as a supervisor that is not well. */
export function sayAlive(file: string = ALIVE_FILE): void {
  void Bun.write(file, new Date().toISOString()).catch(() => {});
}
