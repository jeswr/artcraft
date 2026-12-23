// AUTHORED-BY Claude Opus 5.6
import { describe, expect, it, vi } from 'vitest';
import { describeFailures, describeProgress } from './messages.js';
import { createHostedRelay } from './relay.js';
import { mp3, png, podItem, textBytes, world } from './testing.js';
import type { HostedRelay } from './types.js';
import { importPodAssets } from './usePodUploads.js';

const signal = () => new AbortController().signal;

describe('importing several pod items', () => {
  it('goes on past a failure, uploads what it can, and counts what was sent', async () => {
    const w = world();
    w.files.set(1, png(1)).set(2, textBytes()).set(3, mp3());
    const relay = createHostedRelay(w.ports);
    const seen: string[] = [];
    const outcome = await importPodAssets(relay, [podItem(1), podItem(2), podItem(3, { kind: 'audio', declaredType: 'audio/mpeg' })], {
      signal: signal(),
      onProgress: (progress) => seen.push(describeProgress(progress)),
    });
    expect(outcome.items.map(({ item }) => [item.mediaToken, item.kind])).toEqual([
      ['m_1', 'image'],
      ['m_2', 'audio'],
    ]);
    expect(outcome.failures.map(({ error }) => error)).toEqual(['unsupported-type']);
    expect(outcome.sent).toBe(2);
    expect(describeFailures(outcome)).toMatch(/^1 of 3: ArtCraft doesn't take this file type/);
    expect(seen).toContain('Uploading to ArtCraft (3 of 3)');

    // The same files again: they are there already, so nothing is sent.
    const again = await importPodAssets(relay, [podItem(1)], { signal: signal() });
    expect(again.items[0]!.item.mediaToken).toBe('m_1');
    expect(again.sent).toBe(0);
    expect(w.uploads.map(({ kind }) => kind)).toEqual(['image', 'audio']);
  });

  it('starts nothing after a cancel, and keeps what was done when the relay throws', async () => {
    const stop = new AbortController();
    const relay = { import: vi.fn(async () => (stop.abort(), { ok: true, value: { mediaToken: 'm', url: 'u', kind: 'image' } })) } as unknown as HostedRelay;
    const cancelled = await importPodAssets(relay, [podItem(1), podItem(2)], { signal: stop.signal });
    expect(relay.import).toHaveBeenCalledTimes(1);
    expect(cancelled.items).toHaveLength(1);
    expect(cancelled.failures.map(({ error }) => error)).toEqual(['aborted']);

    const broken = { import: async (_asset: unknown, options: { onStage(stage: string): void }) => (options.onStage('uploading'), Promise.reject(new Error('x'))) } as unknown as HostedRelay;
    // It had started sending: "nothing was uploaded" would be a guess.
    expect((await importPodAssets(broken, [podItem(1)], { signal: signal() })).failures[0]!.error).toBe('upload-failed');
  });
});
