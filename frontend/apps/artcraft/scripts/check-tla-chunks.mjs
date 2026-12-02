// AUTHORED-BY Claude Opus 5.5
// Checks a production build (dist/assets) for chunks that read another chunk's exports before that
// chunk has finished initialising. Run after `vite build` (the app's `build` script does).
//
// vite-plugin-top-level-await rewrites every chunk that has a top-level await OR makes a dynamic
// import: the chunk's body moves into a callback that runs after the `__tla` promises of the chunks it
// imports, so its exports stay `undefined` until then. The plugin makes the importers of a chunk wait
// for its `__tla` only when that chunk has a real top-level await, not when it was rewritten for a
// dynamic import alone. An importer that does not wait then evaluates while the chunk's exports are
// still `undefined` (in the webview run this broke the pod mirror and "My pod" in every build).
//
// Rule: a chunk whose body waits (`let __tla = Promise.all(`) may be imported statically only by
// chunks that import its `__tla` too. Dynamic imports are fine: the plugin makes them await `__tla`.
//
// Usage: node scripts/check-tla-chunks.mjs [dist directory]. Exits 1 and lists every unsafe import.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFERRED_BODY = /^let __tla = Promise\.all\(/m;
const STATIC_IMPORT = /^import\s*(?:\{([^}]*)\}\s*from\s*)?"\.\/([^"]+\.js)";?$/gm;

/**
 * The static imports that can read a waiting chunk's exports too early.
 * @param {Map<string, string>} chunks file name (as the chunks import each other) -> code
 * @returns {{ importer: string, imported: string }[]}
 */
export function unsafeStaticImports(chunks) {
  const deferred = new Set([...chunks].filter(([, code]) => DEFERRED_BODY.test(code)).map(([name]) => name));
  const unsafe = [];
  for (const [importer, code] of chunks) {
    for (const match of code.matchAll(STATIC_IMPORT)) {
      const [, names = "", imported] = match;
      if (deferred.has(imported) && !/\b__tla\b/.test(names)) unsafe.push({ importer, imported });
    }
  }
  return unsafe;
}

function main() {
  const dist = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist"));
  const assets = path.join(dist, "assets");
  const chunks = new Map(
    readdirSync(assets)
      .filter((name) => name.endsWith(".js"))
      .map((name) => [name, readFileSync(path.join(assets, name), "utf8")]),
  );
  if (chunks.size === 0) {
    console.error(`check-tla-chunks: no chunks in ${assets}`);
    process.exit(1);
  }
  const unsafe = unsafeStaticImports(chunks);
  if (unsafe.length > 0) {
    console.error(`check-tla-chunks: ${unsafe.length} chunk import(s) in ${assets} can read exports before they are set:`);
    for (const { importer, imported } of unsafe) console.error(`  ${importer} imports ${imported} without waiting for its __tla`);
    process.exit(1);
  }
  console.log(`check-tla-chunks: ${chunks.size} chunks, no import reads a waiting chunk early`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
