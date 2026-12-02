// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from "vitest";
import { unsafeStaticImports } from "../../../scripts/check-tla-chunks.mjs";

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
      ["store.js", 'import { N as be, __tla as __tla_0 } from "./mirror.js";\nlet __tla = Promise.all([__tla_0]).then(async () => {});\nexport { __tla };'],
      ["host.js", 'const m = await import("./mirror.js").then(async (m) => { await m.__tla; return m; });'],
    ]);
    expect(unsafeStaticImports(chunks)).toEqual([]);
  });
});
