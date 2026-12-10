// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { type BoardItemRef, planBoardPodCopy } from './boards.js';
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
