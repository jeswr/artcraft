// AUTHORED-BY Claude Opus 5.5
// Checks a production build (dist/assets) for chunks that read another chunk's exports before that
// chunk has finished initialising. Run after `vite build` (the app's `build` script does).
//
// vite-plugin-top-level-await rewrites every chunk that has a top-level await OR makes a dynamic
// import. A rewritten chunk that imports another rewritten chunk moves its whole body into a callback
// that runs after the `__tla` promises of those chunks:
//
//   let x;
//   let __tla = Promise.all([(() => { try { return __tla_0; } catch {} })()]).then(async () => { x = …; });
//   export { x as N, __tla };
//
// so its exports stay `undefined` until then (a "waiting" chunk). The plugin makes the importers of a
// chunk wait for its `__tla` only when that chunk has a real top-level await, not when it was rewritten
// for a dynamic import alone. An importer that does not wait evaluates while the waiting chunk's exports
// are still `undefined` (in the webview run this broke the pod mirror and "My pod" in every build).
// A rewritten chunk that imports nothing rewritten runs `(async () => { … })()` instead: its body runs
// synchronously up to its first real `await`, so importing it statically is safe.
//
// The chunks are PARSED (TypeScript's parser, a declared dependency; it reads minified output the same
// as printed output), never matched as text. Rules:
// - A waiting chunk is one that exports `__tla` (under any local name) initialised by
//   `Promise.all([...]).then(...)`. An exported `__tla` in any other shape than that or the async IIFE
//   fails the check: the guard does not guess.
// - Every static import of a waiting chunk (named, namespace, default, side-effect) and every re-export
//   from it (`export { … } from`, `export * from`) needs the importer to import that chunk's `__tla` AND
//   await it: the imported binding is listed in the importer's own `Promise.all([...])`, as the plugin
//   emits when it does wait.
// - A dynamic `import()` of a waiting chunk must be `.then(async (m) => { await m.__tla; … })`.
//
// Usage: node scripts/check-tla-chunks.mjs [dist directory]. Exits 1 and lists every problem.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TLA = "__tla";

const unwrap = (node) => {
  let current = node;
  while (current && ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

/** `Promise.all([...]).then(...)`: the array literal of awaited promises, else undefined. */
function promiseAllThen(expression) {
  const call = unwrap(expression);
  if (!call || !ts.isCallExpression(call)) return undefined;
  const then = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(then) || then.name.text !== "then") return undefined;
  const all = unwrap(then.expression);
  if (!ts.isCallExpression(all) || all.arguments.length !== 1) return undefined;
  const callee = unwrap(all.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "all") return undefined;
  const promise = unwrap(callee.expression);
  if (!ts.isIdentifier(promise) || promise.text !== "Promise") return undefined;
  const list = unwrap(all.arguments[0]);
  return ts.isArrayLiteralExpression(list) ? list : undefined;
}

/** `(async () => { … })()` or `(async function () { … })()`. */
function asyncIife(expression) {
  const call = unwrap(expression);
  if (!call || !ts.isCallExpression(call) || call.arguments.length !== 0) return false;
  const fn = unwrap(call.expression);
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
  return (ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async) !== 0;
}

function identifiersIn(node, into = new Set()) {
  if (ts.isIdentifier(node)) into.add(node.text);
  ts.forEachChild(node, (child) => {
    identifiersIn(child, into); // returns nothing: a truthy return would stop forEachChild
  });
  return into;
}

function containsTlaRead(node) {
  if (ts.isPropertyAccessExpression(node) && node.name.text === TLA) return true;
  return ts.forEachChild(node, containsTlaRead) ?? false;
}

const nameText = (name) => name.text;
const hasExport = (statement) => ts.canHaveModifiers(statement) && (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/**
 * What the check needs from one chunk.
 * @param {string} code
 * @returns {{
 *   imports: { specifier: string, form: string, tlaLocals: string[] }[],
 *   dynamicImports: { specifier: string, awaitsTla: boolean }[],
 *   tla: "waiting" | "immediate" | undefined,
 *   awaited: Set<string>,
 *   problems: string[],
 * }}
 */
export function analyseChunk(code) {
  const source = ts.createSourceFile("chunk.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const imports = [];
  const dynamicImports = [];
  const problems = [];
  const awaited = new Set();
  const declarations = new Map(); // top-level variable name -> initialiser
  let tlaLocal;
  let tlaExports = 0;

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      const tlaLocals = [];
      let form = "side-effect";
      if (clause) {
        if (clause.name) form = "default";
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) form = "namespace";
        if (bindings && ts.isNamedImports(bindings)) {
          form = clause.name ? "default" : "named";
          for (const element of bindings.elements) {
            if (nameText(element.propertyName ?? element.name) === TLA) tlaLocals.push(element.name.text);
          }
        }
      }
      imports.push({ specifier, form, tlaLocals });
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier) {
        const specifier = statement.moduleSpecifier.text;
        const star = !statement.exportClause || ts.isNamespaceExport(statement.exportClause);
        imports.push({ specifier, form: star ? "export-star" : "re-export", tlaLocals: [] });
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            if (nameText(element.name) === TLA) problems.push(`re-exports ${TLA} from "${specifier}", a shape the guard does not recognise`);
          }
        }
      } else if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (nameText(element.name) !== TLA) continue;
          tlaExports++;
          tlaLocal = nameText(element.propertyName ?? element.name);
        }
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        declarations.set(declaration.name.text, declaration.initializer);
        if (hasExport(statement) && declaration.name.text === TLA) {
          tlaExports++;
          tlaLocal = TLA;
        }
      }
    } else if (ts.isExpressionStatement(statement)) {
      // An entry chunk the plugin rewrote runs its `Promise.all([...]).then(...)` as a statement.
      const list = promiseAllThen(statement.expression);
      if (list) identifiersIn(list, awaited);
    }
  }

  let tla;
  if (tlaExports > 1) problems.push(`exports ${TLA} more than once`);
  else if (tlaExports === 1) {
    if (!declarations.has(tlaLocal)) problems.push(`exports ${TLA} (local "${tlaLocal}") without a top-level variable declaration the guard recognises`);
    else {
      const initialiser = declarations.get(tlaLocal);
      const list = initialiser && promiseAllThen(initialiser);
      if (list) {
        tla = "waiting";
        identifiersIn(list, awaited);
      } else if (initialiser && asyncIife(initialiser)) tla = "immediate";
      else problems.push(`exports ${TLA} initialised in a shape the guard does not recognise (neither Promise.all(...).then(...) nor an async IIFE)`);
    }
  }

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) {
        // `import("./x.js").then(async (m) => { await m.__tla; … })`
        const access = node.parent;
        const then = access && ts.isPropertyAccessExpression(access) && access.name.text === "then" ? access.parent : undefined;
        const callback = then && ts.isCallExpression(then) && then.expression === access ? then.arguments[0] : undefined;
        dynamicImports.push({ specifier: argument.text, awaitsTla: !!callback && containsTlaRead(callback) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return { imports, dynamicImports, tla, awaited, problems };
}

/** The chunk a specifier names, as the chunks name each other (relative to `importer`), or undefined. */
function resolveChunk(importer, specifier, chunks) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
    return chunks.has(resolved) ? resolved : undefined;
  }
  // An absolute or base-prefixed address: chunk file names carry a content hash, so the base name is enough.
  const base = specifier.split(/[?#]/)[0].split("/").pop();
  if (!base) return undefined;
  if (chunks.has(base)) return base;
  for (const name of chunks.keys()) if (name.split("/").pop() === base) return name;
  return undefined;
}

/** A specifier that names a script of this build (relative or absolute path to a .js or .mjs file). */
const localScript = (specifier) =>
  /^(\.{1,2}\/|\/)/.test(specifier) && /\.m?js$/.test(specifier.split(/[?#]/)[0]);

/**
 * Every problem in a build: imports that can read a waiting chunk's exports too early, and `__tla`
 * shapes the guard does not recognise (it fails closed on those).
 * @param {Map<string, string>} chunks file name (as the chunks import each other) -> code
 * @returns {{ unsafe: { importer: string, imported: string, form: string }[], unrecognised: { chunk: string, problem: string }[], waiting: string[] }}
 */
export function checkChunks(chunks) {
  const analysed = new Map([...chunks].map(([name, code]) => [name, analyseChunk(code)]));
  const unrecognised = [];
  for (const [chunk, { problems }] of analysed) for (const problem of problems) unrecognised.push({ chunk, problem });
  const waiting = [...analysed].filter(([, a]) => a.tla === "waiting").map(([name]) => name);
  const anyTla = [...analysed].some(([, a]) => a.tla !== undefined);
  if (!anyTla && [...chunks.values()].some((code) => code.includes(TLA))) {
    unrecognised.push({ chunk: "(build)", problem: `${TLA} appears in the build but no chunk exports it in a shape the guard recognises` });
  }
  const isWaiting = new Set(waiting);
  const unsafe = [];
  for (const [importer, a] of analysed) {
    // The `__tla` bindings the importer imports from each chunk and awaits in its own Promise.all.
    const awaitedFrom = new Set();
    for (const entry of a.imports) {
      const target = resolveChunk(importer, entry.specifier, chunks);
      if (target && entry.tlaLocals.some((local) => a.awaited.has(local))) awaitedFrom.add(target);
    }
    for (const entry of [...a.imports, ...a.dynamicImports]) {
      // An import of one of the build's scripts that matches no chunk: the guard cannot see what it
      // reads, so it fails closed rather than pass a build it did not check.
      if (localScript(entry.specifier) && !resolveChunk(importer, entry.specifier, chunks)) {
        unrecognised.push({ chunk: importer, problem: `imports ${entry.specifier}, which is not among the chunks checked` });
      }
    }
    for (const entry of a.imports) {
      const target = resolveChunk(importer, entry.specifier, chunks);
      if (target && isWaiting.has(target) && !awaitedFrom.has(target)) unsafe.push({ importer, imported: target, form: entry.form });
    }
    for (const entry of a.dynamicImports) {
      const target = resolveChunk(importer, entry.specifier, chunks);
      if (target && isWaiting.has(target) && !entry.awaitsTla) unsafe.push({ importer, imported: target, form: "dynamic" });
    }
  }
  return { unsafe, unrecognised, waiting };
}

/**
 * The imports that can read a waiting chunk's exports too early (kept for callers of the first guard).
 * @param {Map<string, string>} chunks
 * @returns {{ importer: string, imported: string }[]}
 */
export function unsafeStaticImports(chunks) {
  return checkChunks(chunks).unsafe.map(({ importer, imported }) => ({ importer, imported }));
}

function main() {
  const dist = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist"));
  const assets = path.join(dist, "assets");
  // Every script under assets/, in subfolders too, named by its path relative to assets/ (the
  // chunks import each other by paths relative to themselves).
  const chunks = new Map(
    readdirSync(assets, { recursive: true })
      .map((name) => String(name).split(path.sep).join("/"))
      .filter((name) => /\.m?js$/.test(name))
      .map((name) => [name, readFileSync(path.join(assets, name), "utf8")]),
  );
  if (chunks.size === 0) {
    console.error(`check-tla-chunks: no chunks in ${assets}`);
    process.exit(1);
  }
  const { unsafe, unrecognised, waiting } = checkChunks(chunks);
  if (unrecognised.length > 0) {
    console.error(`check-tla-chunks: ${unrecognised.length} __tla shape(s) in ${assets} the guard does not recognise, so it cannot say the build is safe:`);
    for (const { chunk, problem } of unrecognised) console.error(`  ${chunk}: ${problem}`);
  }
  if (unsafe.length > 0) {
    console.error(`check-tla-chunks: ${unsafe.length} chunk import(s) in ${assets} can read exports before they are set:`);
    for (const { importer, imported, form } of unsafe) console.error(`  ${importer} imports ${imported} (${form}) without waiting for its __tla`);
  }
  if (unrecognised.length > 0 || unsafe.length > 0) process.exit(1);
  console.log(`check-tla-chunks: ${chunks.size} chunks, ${waiting.length} waiting (${waiting.join(", ") || "none"}), no import reads a waiting chunk early`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
