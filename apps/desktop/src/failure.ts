/**
 * Why Perch did not start, on the screen of somebody who opened the app with a click: there is no
 * terminal to print it in. The app's own window says it, and where the window is what is missing,
 * whatever the platform has for a message.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopDeps } from "./desktop.ts";

const HEADING = "Perch did not start";

/** The page of that window: the sentence, readable, and nothing that runs. */
export function failurePage(text: string): string {
  const escaped = text.replace(/[&<>]/g, (one) => `&#${one.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${HEADING}</title>
<style>
:root { color-scheme: light dark; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 2rem; }
h1 { font-size: 1.25rem; }
p { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
</style></head>
<body><main role="alert"><h1>${HEADING}</h1><p>${escaped}</p></main></body>
</html>`;
}

/** The programs that show a message on a Linux desktop, one of which is usually there. */
export function messageCommand(
  text: string,
  which: (name: string) => string | null = Bun.which,
): string[] | null {
  const commands = [
    ["zenity", "--error", "--no-markup", `--title=${HEADING}`, `--text=${text}`],
    ["kdialog", "--title", HEADING, "--error", text],
    ["xmessage", "-center", `${HEADING}\n\n${text}`],
  ];
  return commands.find(([name = ""]) => which(name) !== null) ?? null;
}

async function platformMessage(text: string): Promise<void> {
  if (process.platform === "win32") {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const { symbols } = dlopen("user32.dll", {
      MessageBoxW: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    const wide = (value: string) => ptr(Buffer.from(`${value}\0`, "utf16le"));
    const MB_ICONERROR = 0x10;
    symbols.MessageBoxW(null, wide(text), wide(HEADING), MB_ICONERROR);
    return;
  }
  const command = messageCommand(text);
  if (command) await Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).exited;
}

/** Shows it and resolves when it has been read, or at once when nothing here can show anything. */
export async function showFailure(
  text: string,
  openWindow: DesktopDeps["openWindow"],
  message: (text: string) => Promise<void> = platformMessage,
): Promise<void> {
  // The data directory can be what is wrong, or another Perch's, so the window keeps nothing there.
  const dataDir = mkdtempSync(join(tmpdir(), "perch-desktop-failure-"));
  try {
    await openWindow({
      url: "about:blank",
      html: failurePage(text),
      title: HEADING,
      dataDir,
      width: 640,
      height: 360,
    });
  } catch {
    await message(text).catch(() => {});
  } finally {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Windows keeps a webview's files for a moment longer; they are in the temporary directory.
    }
  }
}
