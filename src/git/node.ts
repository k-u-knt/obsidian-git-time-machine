import type { execFile } from "child_process";
import type { realpath } from "fs/promises";
import type { PlatformPath } from "path";

export interface NodeModules {
  execFile: typeof execFile;
  realpath: typeof realpath;
  path: PlatformPath;
}

let loaded: Promise<NodeModules> | null = null;

/**
 * The only place where Node.js modules enter the plugin. They are loaded on first use, never when the plugin
 * loads: Obsidian on a phone or tablet has no Node.js, and a module required at load time would stop the whole
 * plugin from loading there. (`npm run build` checks this with scripts/check-bundle.mjs.)
 */
export function loadNode(): Promise<NodeModules> {
  loaded ??= importNode();
  return loaded;
}

async function importNode(): Promise<NodeModules> {
  try {
    const childProcess = await import("child_process");
    const fs = await import("fs/promises");
    const path = await import("path");
    return { execFile: childProcess.execFile, realpath: fs.realpath, path };
  } catch {
    loaded = null;
    throw new Error("Git Time Machine runs the git program, which needs Obsidian on a Mac or PC.");
  }
}
