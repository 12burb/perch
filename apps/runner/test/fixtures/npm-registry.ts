/**
 * A stand-in for the npm registry: whatever package is asked for is there, empty, in the one
 * version OpenCode is pinned at, and every path asked for is kept in `paths`.
 */
import { gzipSync } from "bun";
import agents from "../../../../deploy/agents.json";

const VERSION = agents.agents.opencode.version;

/** A tar of one file, `package/package.json`, which is all a package has to have. */
function tarball(name: string): Uint8Array<ArrayBuffer> {
  const content = JSON.stringify({ name, version: VERSION });
  const blocks = Buffer.alloc(512 + Math.ceil(content.length / 512) * 512 + 1024);
  blocks.write("package/package.json", 0);
  blocks.write("0000644\0", 100);
  blocks.write("0000000\0", 108);
  blocks.write("0000000\0", 116);
  blocks.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  blocks.write("00000000000\0", 136);
  blocks.write("        ", 148);
  blocks.write("0", 156);
  blocks.write("ustar\0" + "00", 257);
  const sum = blocks.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  blocks.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  blocks.write(content, 512);
  return gzipSync(blocks);
}

export function startRegistry(paths: string[]): { url: string; close(): void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request): Response {
      const path = decodeURIComponent(new URL(request.url).pathname);
      paths.push(path);
      const [, file] = path.split("/-/");
      if (path.startsWith("/-/")) return Response.json({});
      const name = path.slice(1).replace(/\/-\/.*$/, "");
      if (file) return new Response(tarball(name));
      return Response.json({
        name,
        "dist-tags": { latest: VERSION },
        versions: {
          [VERSION]: {
            name,
            version: VERSION,
            dist: { tarball: `http://127.0.0.1:${server.port}/${name}/-/package.tgz` },
          },
        },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, close: () => server.stop(true) };
}
