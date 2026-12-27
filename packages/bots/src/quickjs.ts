/// <reference path="./assets.d.ts" />
/**
 * QuickJS with its wasm embedded (spec §2: one binary; ADR-0060), as apps/cli/src/pglite-runtime.ts
 * does for PGlite. Left to itself the package reads the file from beside its own code, which is not
 * there in a compiled perch: no code bot ran in one, and no pattern trigger matched.
 */
import { isAbsolute, join } from "node:path";
import wasm from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSWASMModule,
  RELEASE_SYNC,
} from "quickjs-emscripten";

/** In the npm bundle the import is relative to the bundle, not to where perch was started. */
const wasmPath = isAbsolute(wasm) ? wasm : join(import.meta.dir, wasm);

let loading: Promise<QuickJSWASMModule> | null = null;

/** The one QuickJS of this process; a load that failed is tried again by the next caller. */
export function quickJS(): Promise<QuickJSWASMModule> {
  loading ??= (async () => {
    const wasmBinary = await Bun.file(wasmPath).arrayBuffer();
    return newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmBinary }));
  })().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}
