import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "../../../..");

/**
 * The OpenCode binary `deploy/agents.json` pins, from the packages the spike installs: its own
 * postinstall has not run here, so `node_modules/.bin/opencode` is a placeholder and the binary is
 * in the package for this platform. Null where that package is not installed or will not start.
 */
export function pinnedOpenCode(): string | null {
  // How a server is stopped is not the same there, and these tests start and stop a dozen.
  if (process.platform === "win32") return null;
  const pinned = JSON.parse(readFileSync(join(ROOT, "deploy/agents.json"), "utf8")) as {
    agents: { opencode: { version: string } };
  };
  const link = join(ROOT, "spikes/opencode/node_modules/opencode-ai");
  if (!existsSync(link)) return null;
  const beside = dirname(realpathSync(link));
  const name = `opencode-${process.platform}-${process.arch}`;
  for (const variant of [name, `${name}-baseline`, `${name}-musl`, `${name}-baseline-musl`]) {
    const binary = join(beside, variant, "bin", "opencode");
    if (!existsSync(binary)) continue;
    const said = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    if (said.exitCode !== 0) continue;
    return said.stdout.toString().trim() === pinned.agents.opencode.version ? binary : null;
  }
  return null;
}
