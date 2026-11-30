// Checks the built plugin (main.js) for the two things that unit tests and Obsidian's mobile emulation cannot show.
//
// 1. It loads where there is no Node: Obsidian on an iPad or iPhone. The emulation on a desktop still has
//    Node, so only this check shows a Node module creeping into load time. main.js is evaluated in an empty
//    context: no `process`, no `Buffer`, and a `require` that knows only the modules Obsidian itself provides.
// 2. On a desktop, Node modules are loaded with require(). The source says `await import("child_process")`
//    (src/git/node.ts); esbuild must turn that into require(), because Electron's renderer cannot import() a
//    Node module: git would never be found. Tests run in Node, where import() works, so they cannot see it.
import { readFile } from "fs/promises";
import { builtinModules } from "module";
import process from "process";
import vm from "vm";

// The file to check; another path can be given to try the check on a changed copy.
const FILE = process.argv[2] ?? "main.js";
// Not "electron": esbuild leaves it external, but it exists only in the desktop app.
const PROVIDED = [/^obsidian$/, /^@codemirror\//, /^@lezer\//];
const NODE = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** Stands in for anything Obsidian provides: can be called, constructed, extended and read from, to any depth. */
function stub() {
  const target = function () {};
  const proxy = new Proxy(target, {
    get: (t, key) => (key === "prototype" ? t.prototype : typeof key === "symbol" ? undefined : proxy),
    apply: () => proxy,
    construct: () => proxy,
  });
  return proxy;
}

const requested = [];
function require(name) {
  requested.push(name);
  if (NODE.has(name)) throw new Error(`Node module required at load: ${name}`);
  if (PROVIDED.some((p) => p.test(name))) return stub();
  throw new Error(`Module required at load that Obsidian on a phone or tablet does not provide: ${name}`);
}

const code = await readFile(FILE, "utf8");
const module = { exports: {} };
const sandbox = { require, module, exports: module.exports };
sandbox.window = sandbox.globalThis = sandbox.self = sandbox;
try {
  vm.runInNewContext(code, sandbox, { filename: FILE });
  if (typeof (module.exports.default ?? module.exports) !== "function") throw new Error("main.js does not export the plugin class");
} catch (e) {
  console.error(`[bundle check] FAILED: ${e instanceof Error ? e.message : String(e)}`);
  console.error("The plugin would not load on an iPad or iPhone. Node modules may only be loaded on first use, through loadNode() in src/git/node.ts.");
  process.exit(1);
}
const nativeImport = /\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/.exec(code);
if (nativeImport) {
  console.error(`[bundle check] FAILED: ${FILE} loads "${nativeImport[1]}" with import(), which Obsidian's desktop app cannot resolve.`);
  console.error('Keep `supported: { "dynamic-import": false }` in esbuild.config.mjs so that import() becomes require().');
  process.exit(1);
}
console.log(`[bundle check] ${FILE} loads without Node (required at load: ${[...new Set(requested)].join(", ")}) and loads Node modules with require().`);
