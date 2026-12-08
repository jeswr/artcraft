// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from "vitest";
import { checkChunks, unsafeStaticImports } from "../../../scripts/check-tla-chunks.mjs";

// Chunk shapes as vite-plugin-top-level-await emits them: a chunk rewritten for a dynamic import waits for
// the `__tla` of what it imports before it sets its exports.
const waiting = [
  'import { a as entryValue, __tla as __tla_0 } from "./index-entry.js";',
  "let vocab;",
  "let __tla = Promise.all([(() => { try { return __tla_0; } catch {} })()]).then(async () => {",
  '  vocab = { channel: "x" };',
  '  const load = () => import("./lazy.js");',
  "});",
  "export { vocab as N, __tla };",
].join("\n");

// The same chunk as `vite build --minify esbuild` prints it: renamed bindings, one line.
const waitingMinified =
  'import{a as e,__tla as t}from"./index-entry.js";let vf,Sf,$1=Promise.all([(()=>{try{return t}catch{}})()]).then(async()=>{vf={channel:"x"};const n=()=>import("./lazy.js")});export{vf as N,$1 as __tla};';

// An entry the plugin rewrote with no rewritten imports: its body runs synchronously, so it is safe to import.
const immediate = 'let __tla = (async () => { const x = 1; })();\nexport { __tla };';

const run = (entries: [string, string][]) => checkChunks(new Map([["index-entry.js", immediate], ...entries]));
const unsafeOf = (entries: [string, string][]) => run(entries).unsafe.map(({ importer, imported }) => ({ importer, imported }));

describe("check-tla-chunks", () => {
  it("flags a chunk that imports a waiting chunk without waiting (the round 8 mirror-store shape)", () => {
    const chunks = new Map([
      ["mirror.js", waiting],
      ["mirror-store.js", 'import { N as be } from "./mirror.js";\nconst kinds = [be.channel];\nexport { kinds as k };'],
    ]);
    expect(unsafeStaticImports(chunks)).toEqual([{ importer: "mirror-store.js", imported: "mirror.js" }]);
  });

  it("accepts importers that wait for __tla and dynamic imports of a waiting chunk", () => {
    const chunks = new Map([
      ["mirror.js", waiting],
      ["store.js", 'import { N as be, __tla as __tla_0 } from "./mirror.js";\nlet __tla = Promise.all([(() => { try { return __tla_0; } catch {} })()]).then(async () => {});\nexport { __tla };'],
      ["host.js", 'const m = await import("./mirror.js").then(async (m) => { await m.__tla; return m; });'],
    ]);
    expect(unsafeStaticImports(chunks)).toEqual([]);
  });

  it("finds a minified waiting chunk (build.minify) and its importers", () => {
    const result = run([
      ["mirror.js", waitingMinified],
      ["lazy.js", "export const x=1;"],
      ["mirror-store.js", 'import{N as b}from"./mirror.js";const k=[b.channel];export{k};'],
    ]);
    expect(result.waiting).toEqual(["mirror.js"]);
    expect(result.unrecognised).toEqual([]);
    expect(result.unsafe.map((u) => u.importer)).toEqual(["mirror-store.js"]);
  });

  it("accepts a minified importer that imports and awaits the __tla", () => {
    expect(
      unsafeOf([
        ["mirror.js", waitingMinified],
        ["store.js", 'import{N as b,__tla as q}from"./mirror.js";let r=Promise.all([(()=>{try{return q}catch{}})()]).then(async()=>{});export{r as __tla};'],
      ]),
    ).toEqual([]);
  });

  it("flags every import form that reads a waiting chunk without its __tla (esnext target: one-line importers)", () => {
    const forms: [string, string][] = [
      ["one-line.js", 'import{O as W,P as V}from"./mirror.js";import"./other.js";W(V);'],
      ["namespace.js", 'import * as ns from "./mirror.js";\nns.N;'],
      ["default.js", 'import d, { N } from "./mirror.js";\nd(N);'],
      ["side-effect.js", 'import "./mirror.js";'],
      ["facade.js", 'export { N } from "./mirror.js";'],
      ["star.js", 'export * from "./mirror.js";'],
      ["star-as.js", 'export * as m from "./mirror.js";'],
      ["single-quotes.js", "import { N } from './mirror.js';\nN.channel;"],
      ["trailing-comment.js", 'import { N } from "./mirror.js"; // read early\nN.channel;'],
      ["multi-line.js", 'import {\n  N as be,\n  other\n} from "./mirror.js"\nbe.channel;'],
    ];
    const unsafe = unsafeOf([["mirror.js", waiting], ["other.js", "export const o = 1;"], ...forms]);
    expect(unsafe.map((u) => u.importer).sort()).toEqual(forms.map(([name]) => name).sort());
    expect(new Set(unsafe.map((u) => u.imported))).toEqual(new Set(["mirror.js"]));
  });

  it("does not count an imported __tla that the importer never awaits", () => {
    const unsafe = unsafeOf([
      ["mirror.js", waiting],
      ["store.js", 'import { N, __tla as __tla_0 } from "./mirror.js";\nexport const k = [N.channel];'],
    ]);
    expect(unsafe).toEqual([{ importer: "store.js", imported: "mirror.js" }]);
  });

  it("accepts a re-export when the importer awaits the __tla it imports beside it (the plugin's facade shape)", () => {
    expect(
      unsafeOf([
        ["mirror.js", waiting],
        [
          "facade.js",
          'import { __tla as __tla_0 } from "./mirror.js";\nexport { N } from "./mirror.js";\nlet __tla = Promise.all([(() => { try { return __tla_0; } catch {} })()]).then(async () => {});\nexport { __tla };',
        ],
      ]),
    ).toEqual([]);
  });

  it("accepts an entry that runs its wait as a statement", () => {
    expect(
      unsafeOf([
        ["mirror.js", waiting],
        ["main.js", 'import { N, __tla as __tla_0 } from "./mirror.js";\nPromise.all([(() => { try { return __tla_0; } catch {} })()]).then(async () => { N.channel; });'],
      ]),
    ).toEqual([]);
  });

  it("flags a dynamic import of a waiting chunk that does not await its __tla", () => {
    expect(unsafeOf([["mirror.js", waiting], ["lazy-host.js", 'const m = import("./mirror.js");']])).toEqual([
      { importer: "lazy-host.js", imported: "mirror.js" },
    ]);
  });

  it("imports of chunks that do not wait are fine", () => {
    expect(unsafeOf([["plain.js", "export const p = 1;"], ["user.js", 'import { p } from "./plain.js";\nimport { __tla } from "./index-entry.js";']])).toEqual([]);
  });

  it("fails closed on an exported __tla it does not recognise", () => {
    const shapes = [
      "let __tla = somethingElse();\nexport { __tla };",
      "let t = new Promise(() => {});\nexport { t as __tla };",
      'export { __tla } from "./mirror.js";',
      "export { missing as __tla };",
    ];
    for (const shape of shapes) {
      const result = run([["mirror.js", waiting], ["odd.js", shape]]);
      expect(result.unrecognised.map((u) => u.chunk), shape).toContain("odd.js");
    }
  });

  it("fails closed when __tla appears but no chunk exports it in a known shape", () => {
    const result = checkChunks(new Map([["a.js", "const __tla = 1;"]]));
    expect(result.unrecognised).not.toEqual([]);
  });

  it("finds a waiting chunk in a subfolder and fails closed on an import of a script it was not given", () => {
    const nested = run([
      ["sub/mirror.mjs", waiting],
      ["store.js", 'import { a } from "./sub/mirror.mjs";\nconsole.log(a);'],
    ]);
    expect(nested.unsafe.map((u) => u.imported)).toContain("sub/mirror.mjs");
    const missing = run([["store.js", 'import { a } from "./elsewhere/mirror.mjs";\nconsole.log(a);']]);
    expect(missing.unrecognised.map((u) => u.chunk)).toContain("store.js");
  });
});
