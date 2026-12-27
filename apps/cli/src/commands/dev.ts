/**
 * `perch dev` (spec §2 laptop mode): api + web + the in-process runner on PGlite under ~/.perch. No
 * Docker, no Postgres; the master key is generated on first run; the setup wizard runs once in the
 * browser. Binds 127.0.0.1 unless --host says otherwise. The boot itself lives in ../laptop.ts, shared
 * with the desktop app.
 */
import { parseArgs } from "node:util";
import { isLoopback } from "@perch/api/env";
import { laptopPort, previewPortFlag, startLaptop } from "../laptop.ts";
import { stopSignals } from "../signals.ts";

const HELP = `perch dev [options]

Options:
  --port <n>          port to listen on (default: PORT or 3000; 0 picks a free port)
  --host <addr>       address to bind (default: 127.0.0.1)
  --data-dir <path>   where PGlite, files, and the master key live (default: ~/.perch)
  --public-url <url>  PERCH_PUBLIC_URL when it differs from http://<host>:<port>
  --preview-port <n>  PERCH_PREVIEW_PORT: the port previews have to themselves (default: 7373, or a
                      free one when that is taken; 0 picks a free port)
  --preview-url <url>  PERCH_PREVIEW_URL when browsers reach that port at another address
  --preview-domain <d>  PERCH_PREVIEW_DOMAIN: a hostname per preview instead of a path
  --log-level <lvl>   trace|debug|info|warn|error|fatal|silent (default: info)
  -h, --help          show this help`;

export async function runDev(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      "data-dir": { type: "string" },
      "public-url": { type: "string" },
      "preview-port": { type: "string" },
      "preview-url": { type: "string" },
      "preview-domain": { type: "string" },
      "log-level": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const port = laptopPort(values.port);
  if (port === null) {
    console.error(`bad port: ${values.port}`);
    return 2;
  }
  const previewPort = previewPortFlag(values["preview-port"]);
  if (previewPort === null) {
    console.error(`bad preview port: ${values["preview-port"]}`);
    return 2;
  }
  // Listened for from before the boot: a stop that arrives while the first one is still making the
  // database (docker stop right after docker run) waits for it, rather than leaving half of one.
  const signalled = new Promise<void>((resolve) => {
    for (const signal of stopSignals()) process.once(signal, () => resolve());
  });
  const laptop = await startLaptop({
    dataDir: values["data-dir"],
    port,
    host: values.host,
    publicUrl: values["public-url"],
    previewPort,
    previewUrl: values["preview-url"],
    previewDomain: values["preview-domain"],
    logLevel: values["log-level"],
  });
  // The same Perch by its other name, which is the one a browser will keep a passkey for.
  const { hostname, port: at } = new URL(laptop.url);
  const byName = isLoopback(laptop.url) && hostname !== "localhost" && port !== 0;
  console.log(
    [
      `perch dev: ${laptop.url}`,
      ...(byName ? [`  for passkeys: http://localhost:${at}`] : []),
      `  previews: ${laptop.previewUrl ?? "no address of their own yet; set PERCH_PREVIEW_URL"}`,
      `  data: ${laptop.dataDir}`,
      `  runner: ${laptop.runnerName}`,
    ].join("\n"),
  );
  await signalled;
  await laptop.stop();
  return 0;
}
