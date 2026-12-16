// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { canonicalJson, readPodMediaRef } from './board-pod-ref.js';

const ASSET = 'https://pod.example/alice/creative-assets/2026/12/a#it';

describe('readPodMediaRef', () => {
  it('reads the shapes the copier writes, as fresh objects', () => {
    const input = { asset: ASSET };
    const read = readPodMediaRef(input);
    expect(read).toEqual(input);
    expect(read).not.toBe(input);
    for (const status of ['pending', 'failed', 'not-queued']) expect(readPodMediaRef({ status })).toEqual({ status });
    for (const reason of ['not-uploaded', 'skipped', 'deleted', 'unusable-record']) {
      expect(readPodMediaRef({ status: 'not-copied', reason })).toEqual({ status: 'not-copied', reason });
    }
  });

  it('refuses every other value', () => {
    const refused: unknown[] = [
      null, 'x', [], ASSET, { asset: ASSET, extra: 1 }, { asset: 'https://pod.example/a' }, { asset: 'https://pod.example/a#me' },
      { asset: 'https://pod.example/a?q=1#it' }, { asset: 'https://u:p@pod.example/a#it' }, { asset: 'javascript:alert(1)#it' },
      { asset: 'data:text/plain,x#it' }, { status: 'saved' }, { status: 'pending', reason: 'x' }, { status: 'not-copied' },
      { status: 'not-copied', reason: 'not-media' }, { status: 'not-copied', reason: 'other' }, Object.create({ asset: ASSET }),
    ];
    for (const value of refused) expect(readPodMediaRef(value)).toBeUndefined();
  });
});

describe('canonicalJson', () => {
  it('ignores key order and refuses unbounded depth', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe(canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
    let deep: unknown = 1;
    for (let i = 0; i < 100; i++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(RangeError);
  });
});
