import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as media from './media.js';

const LIBS = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FORBIDDEN = /from\s+['"](@storyteller\/pod-gallery\/relay|@storyteller\/pod-relay\/core)['"]/;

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
  it('are not imported by any UI library: only the relay and the app runtime may read raw pod addresses', () => {
    const offenders = sources(join(LIBS, 'components')).filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('are not re-exported from the entry the gallery imports', () => {
    expect(Object.keys(media).sort()).not.toContain('podAssetDescriptionUrl');
    expect(Object.keys(media).sort()).not.toContain('readPodOriginal');
  });
});
