// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { type BoardItemRef, boardsShowing, planBoardPodCopy } from './boards.js';
import type { ItemState } from './types.js';

const POD = 'https://pod.example/creative-assets/2026/12/';
const saved = (name: string): ItemState => ({ kind: 'saved', descriptionUrl: `${POD}${name}`, thumbnail: 'none' });

describe('planBoardPodCopy', () => {
  const states: Record<string, ItemState> = {
    'mf_saved_a': saved('aaa'),
    'mf_saved_a_twin': saved('aaa'), // a second hosted token sharing the same pod copy
    'mf_saved_b': saved('bbb'),
    'mf_pending': { kind: 'pending', attempts: 1 },
    'mf_failed': { kind: 'failed', reason: 'store', attempts: 3 },
    'mf_skipped': { kind: 'skipped', reason: 'too-large' },
    'mf_removing': { kind: 'removing', attempts: 0 },
    'mf_bad_address': { kind: 'saved', descriptionUrl: 'not a url', thumbnail: 'none' },
  };
  const items: BoardItemRef[] = [
    { id: 'i1', kind: 'image', mediaId: 'mf_saved_b' },
    { id: 'i2', kind: 'image', mediaId: 'mf_saved_a' },
    { id: 'i3', kind: 'video', mediaId: 'mf_saved_a_twin' },
    { id: 'i4', kind: 'image', mediaId: 'mf_pending' },
    { id: 'i5', kind: 'video', mediaId: 'mf_failed' },
    { id: 'i6', kind: 'image', mediaId: 'mf_skipped' },
    { id: 'i7', kind: 'image', mediaId: 'mf_removing' },
    { id: 'i8', kind: 'image', mediaId: 'mf_unknown' },
    { id: 'i9', kind: 'image', mediaId: null },
    { id: 'i10', kind: 'text' },
    { id: 'i11', kind: 'link' },
    { id: 'i12', kind: 'image', mediaId: 'mf_bad_address' },
  ];
  const plan = planBoardPodCopy(items, (token) => states[token]);

  it('references only saved pod copies, in board order and each once', () => {
    expect(plan.members).toEqual([`${POD}bbb#it`, `${POD}aaa#it`]);
    for (const member of plan.members) expect(member.startsWith(POD)).toBe(true);
  });

  it('never carries a hosted token into what the pod copy may name', () => {
    const everything = JSON.stringify(plan);
    for (const token of Object.keys(states).concat('mf_unknown')) expect(everything).not.toContain(token);
  });

  it('places every board item in exactly one list', () => {
    const placed = [
      ...plan.pending,
      ...plan.failed,
      ...plan.notQueued,
      ...plan.notCopied.map((n) => n.id),
    ];
    const savedIds = items.filter((i) => states[i.mediaId ?? '']?.kind === 'saved' && i.mediaId !== 'mf_bad_address').map((i) => i.id);
    expect(new Set([...placed, ...savedIds]).size).toBe(items.length);
    expect(placed.length + savedIds.length).toBe(items.length);
  });

  it('treats a saved item with an unusable address as not copied, not as waiting', () => {
    expect(plan.pending).not.toContain('i12');
    expect(plan.notCopied).toContainEqual({ id: 'i12', reason: 'unusable-record' });
    expect(plan.members.some((m) => m.includes('not a url'))).toBe(false);
  });

  it('sorts unsaved media by what can still happen to them', () => {
    expect(plan.pending).toContain('i4');
    expect(plan.failed).toEqual(['i5']);
    expect(plan.notQueued).toEqual(['i8']);
    expect(plan.notCopied).toEqual(
      expect.arrayContaining([
        { id: 'i6', reason: 'skipped' },
        { id: 'i7', reason: 'deleted' },
        { id: 'i9', reason: 'not-uploaded' },
        { id: 'i10', reason: 'not-media' },
        { id: 'i11', reason: 'not-media' },
      ]),
    );
  });

  it('counts media items, and saved ones per placement', () => {
    expect(plan.mediaSaved).toBeLessThan(plan.mediaTotal);
    expect(plan.mediaSaved).toBeGreaterThan(plan.members.length); // two placements share one copy
    expect(plan.mediaTotal).toBe(items.filter((i) => i.kind === 'image' || i.kind === 'video').length);
  });

  it('counts an item skipped because it was deleted from ArtCraft as deleted, not as skipped', () => {
    const p = planBoardPodCopy([{ id: 'd', kind: 'image', mediaId: 'mf_gone' }], () => ({ kind: 'skipped', reason: 'hosted-deleted' }));
    expect(p.notCopied).toEqual([{ id: 'd', reason: 'deleted' }]);
  });
});

describe('planBoardPodCopy with a restored pod reference (restore rule 1)', () => {
  const ASSET = `${POD}restored#it`;
  const one = (item: BoardItemRef, state?: ItemState) => planBoardPodCopy([item], () => state);

  it('keeps an item with no hosted token and a pod asset as a member, counted as saved', () => {
    const plan = one({ id: 'p', kind: 'image', mediaId: null, podRef: { asset: ASSET } });
    expect(plan.members).toEqual([ASSET]);
    expect(plan.mediaSaved).toBe(plan.mediaTotal);
    expect(plan.fromPod).toEqual(['p']);
    expect(plan.notCopied).toEqual([]);
  });

  it.each<[string, ItemState | undefined]>([
    ['unknown', undefined],
    ['pending', { kind: 'pending', attempts: 0 }],
    ['failed', { kind: 'failed', reason: 'store', attempts: 3 }],
    ['skipped', { kind: 'skipped', reason: 'too-large' }],
    ['deleted', { kind: 'skipped', reason: 'hosted-deleted' }],
    ['removing', { kind: 'removing', attempts: 0 }],
    ['saved with an unusable address', { kind: 'saved', descriptionUrl: 'not a url', thumbnail: 'none' }],
  ])('never downgrades a pod asset because the mirror says %s', (_, state) => {
    const plan = one({ id: 'p', kind: 'video', mediaId: 'mf_x', podRef: { asset: ASSET } }, state);
    expect(plan.members).toEqual([ASSET]);
    expect(plan.mediaSaved).toBe(1);
  });

  it('lets the mirror’s own saved copy win over the pod reference', () => {
    const plan = one({ id: 'p', kind: 'image', mediaId: 'mf_x', podRef: { asset: ASSET } }, saved('mirror'));
    expect(plan.members).toEqual([`${POD}mirror#it`]);
    expect(plan.fromPod).toEqual([]);
  });

  it('carries a status reference of a tokenless item verbatim, in its own list', () => {
    const ref = { status: 'not-copied', reason: 'deleted' } as const;
    const plan = one({ id: 'p', kind: 'image', mediaId: null, podRef: ref });
    expect(plan.carried).toEqual([{ id: 'p', ref }]);
    expect([...plan.pending, ...plan.failed, ...plan.notQueued, ...plan.notCopied.map((n) => n.id)]).toEqual([]);
  });

  it('ignores a malformed pod reference', () => {
    const plan = one({ id: 'p', kind: 'image', mediaId: null, podRef: { asset: `${POD}x`, extra: true } });
    expect(plan.notCopied).toEqual([{ id: 'p', reason: 'not-uploaded' }]);
    expect(plan.members).toEqual([]);
  });
});

describe('boardsShowing', () => {
  it('names the boards that show an item, on the grid or the canvas, by its ArtCraft item or by a restored reference', () => {
    const image = (over: Partial<BoardItemRef>): BoardItemRef => ({ id: 'i', kind: 'image', ...over });
    const boards = [
      { id: 'b1', name: 'By token', items: { i: image({ mediaId: 'm_1' }) } },
      { id: 'b2', name: 'Restored', items: { i: image({ podRef: { asset: `${POD}a#it` } }) } },
      { id: 'b3', name: 'On the canvas', items: {} },
      { id: 'b4', name: 'Another picture', items: { i: image({ mediaId: 'm_2' }) } },
    ];
    const source = { list: () => boards, canvasFor: (id: string) => (id === 'b3' ? { nodes: { n: image({ id: 'n', mediaId: 'm_1' }) } } : null) };
    const stateOf = (token: string) => saved(token === 'm_1' ? 'a' : 'b');
    expect(boardsShowing(source, stateOf, `${POD}a`)).toEqual(['By token', 'Restored', 'On the canvas']);
    expect(boardsShowing(source, stateOf, `${POD}c`)).toEqual([]);
  });
});
