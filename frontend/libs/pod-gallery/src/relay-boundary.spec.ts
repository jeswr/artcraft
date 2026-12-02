import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as media from './media.js';

const LIBS = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/**
 * The relay-only entry points by package name, or by a relative path into either library's sources or
 * build (the entry file, or the modules it re-exports): `../pod-gallery/src/relay`, `../../pod-relay/src/lib/relay.js`.
 */
const SPECIFIER = String.raw`@storyteller\/pod-gallery\/relay|@storyteller\/pod-relay\/core|(?:\.{1,2}\/)+(?:[\w.-]+\/)*?(?:pod-gallery\/(?:src|dist)\/(?:relay|lib\/read|lib\/ref)|pod-relay\/(?:src|dist)\/(?:core|lib\/relay))(?:\.[cm]?[jt]sx?)?`;
/** Any way a module can name one: `import … from`, `export … from`, a bare `import '…'`, `import('…')`, `require('…')`. */
const FORBIDDEN = new RegExp(String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"\`](?:${SPECIFIER})['"\`]`);
/** The libraries that ARE the relay: the pod-gallery entry itself and the relay that uses it. */
const RELAY_LIBS = new Set(['pod-gallery', 'pod-relay']);

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (/\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name) && !name.endsWith('.d.ts')) found.push(path);
  }
  return found;
}

describe('the relay-only entry points', () => {
  it('are not imported by any library other than the relay: only the relay and the app runtime may read raw pod addresses', () => {
    const libs = readdirSync(LIBS).filter((name) => !RELAY_LIBS.has(name) && statSync(join(LIBS, name)).isDirectory());
    const offenders = libs.flatMap((name) => sources(join(LIBS, name))).filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('catches every form of import, not only a static one (review N11)', () => {
    for (const source of [
      "import { podAssetDescriptionUrl } from '@storyteller/pod-gallery/relay';",
      'export { createHostedRelay } from "@storyteller/pod-relay/core";',
      "export * from '@storyteller/pod-gallery/relay';",
      "const relay = await import('@storyteller/pod-relay/core');",
      "import '@storyteller/pod-gallery/relay';",
      "const r = require('@storyteller/pod-relay/core');",
    ]) {
      expect(FORBIDDEN.test(source), source).toBe(true);
    }
  });

  it('catches a relative path into either library, not only the package name (review R4)', () => {
    for (const source of [
      "import { podAssetDescriptionUrl } from '../../pod-gallery/src/relay';",
      "import { readPodOriginal } from '../../../pod-gallery/src/lib/read.js';",
      "export * from '../pod-gallery/dist/relay.js';",
      "const relay = await import('../../pod-relay/src/core.ts');",
      "import { createHostedRelay } from '../../pod-relay/src/lib/relay.js';",
    ]) {
      expect(FORBIDDEN.test(source), source).toBe(true);
    }
    expect(FORBIDDEN.test("import { usePodImport } from '@storyteller/pod-relay';")).toBe(false);
    expect(FORBIDDEN.test("import { podAssetKey } from '@storyteller/pod-gallery';")).toBe(false);
    expect(FORBIDDEN.test("import { usePodImport } from '../../pod-relay/src/index';")).toBe(false);
    expect(FORBIDDEN.test("import { relayThing } from './lib/relay.js';")).toBe(false);
  });

  it('are not re-exported from the entry the gallery imports', () => {
    expect(Object.keys(media).sort()).not.toContain('podAssetDescriptionUrl');
    expect(Object.keys(media).sort()).not.toContain('readPodOriginal');
  });
});
