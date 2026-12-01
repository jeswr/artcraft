import type { MediaLoader } from '@jeswr/pod-media-loader';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mintPodMediaAddress } from './address.js';
import { readPodOriginal } from './read.js';

const address = mintPodMediaAddress('https://pod.example/alice/library/2026/06/a.png');

function loaderFor(result: Awaited<ReturnType<MediaLoader['acquire']>>) {
  const release = vi.fn();
  const invalidate = vi.fn();
  const acquire = vi.fn(async (_url: string, _options?: unknown) => (result.ok ? { ok: true as const, value: { ...result.value, release } } : result));
  return { loader: { acquire, invalidate } as unknown as MediaLoader, acquire, release, invalidate };
}

afterEach(() => vi.unstubAllGlobals());

describe('reading one whole pod file', () => {
  it('reads it inert (any type, for the caller to sniff), then releases and drops the cached copy', async () => {
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array([1, 2, 3])));
    const t = loaderFor({ ok: true, value: { url: 'blob:x', contentType: 'application/octet-stream', bytes: 3, release: () => undefined } });
    const result = await readPodOriginal(t.loader, address);
    expect(result.ok && result.value.bytes.size).toBe(3);
    expect(t.acquire).toHaveBeenCalledWith('https://pod.example/alice/library/2026/06/a.png', expect.objectContaining({ inert: true }));
    expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.invalidate).toHaveBeenCalledWith('https://pod.example/alice/library/2026/06/a.png');
  });

  it('turns the loader failures into closed kinds, and a refusal into sign-in once the session ended', async () => {
    const failing = (code: 'too-large' | 'over-budget' | 'out-of-scope' | 'forbidden' | 'purged') =>
      loaderFor({ ok: false, error: { code, message: code } });
    expect(await readPodOriginal(failing('too-large').loader, address)).toEqual({ ok: false, error: 'too-large' });
    expect(await readPodOriginal(failing('over-budget').loader, address)).toEqual({ ok: false, error: 'busy' });
    expect(await readPodOriginal(failing('out-of-scope').loader, address)).toEqual({ ok: false, error: 'failed' });
    expect(await readPodOriginal(failing('purged').loader, address)).toEqual({ ok: false, error: 'aborted' });
    expect(await readPodOriginal(failing('forbidden').loader, address)).toEqual({ ok: false, error: 'forbidden' });
    expect(await readPodOriginal(failing('forbidden').loader, address, { sessionEnded: () => true })).toEqual({ ok: false, error: 'sign-in' });
  });
});
