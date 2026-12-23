// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PodRelayProvider } from './context.js';
import { describeAway } from './messages.js';
import { podItem } from './testing.js';
import type { HostedRelay } from './types.js';
import { usePodUploads } from './usePodUploads.js';

afterEach(cleanup);

describe('usePodUploads', () => {
  it('is not available without a relay', async () => {
    const { result } = renderHook(() => usePodUploads());
    expect(result.current.available).toBe(false);
    expect(await result.current.run([podItem(1)])).toBeNull();
  });

  it('stops when the view goes, and gives the outcome to onAway instead of the caller', async () => {
    let finish!: () => void;
    let aborted: AbortSignal | undefined;
    const relay = {
      import: (_asset: unknown, options: { signal: AbortSignal }) => {
        aborted = options.signal;
        return new Promise((resolve) => (finish = () => resolve({ ok: false, error: 'upload-may-finish' })));
      },
    } as unknown as HostedRelay;
    const access = { sessionKey: 'a', open: async () => relay };
    const away = vi.fn();
    const { result, unmount } = renderHook(() => usePodUploads(away), { wrapper: ({ children }: { children: ReactNode }) => <PodRelayProvider access={access}>{children}</PodRelayProvider> });
    let answer!: ReturnType<typeof result.current.run>;
    await act(async () => {
      answer = result.current.run([podItem(1)]);
    });
    expect(result.current.progress).toEqual({ done: 0, total: 1, stage: null });
    expect(await result.current.run([podItem(2)])).toBeNull();
    unmount();
    expect(aborted!.aborted).toBe(true);
    finish();
    expect(await answer).toBeNull();
    expect(away).toHaveBeenCalledTimes(1);
    expect(describeAway(away.mock.calls[0]![0])).toMatch(/may still arrive/);
  });
});
