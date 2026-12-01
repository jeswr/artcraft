import { describe, expect, it, vi } from 'vitest';
import { createHostedRelay } from './relay.js';
import { ACCOUNT, glb, hex, mp4, png, podItem, textBytes, world } from './testing.js';
import type { ImportOptions } from './types.js';

const yes: ImportOptions = { confirm: () => true };
const OTHER = { ...ACCOUNT, username: 'bob_hosted' };

function setup() {
  const w = world();
  w.files.set(1, png(1));
  const relay = createHostedRelay(w.ports);
  return { w, relay };
}

describe('importing a pod item into the hosted library', () => {
  it('asks what will be sent before anything is uploaded, then uploads once and returns the hosted item', async () => {
    const { w, relay } = setup();
    const seen: unknown[] = [];
    const result = await relay.import(podItem(1), {
      confirm: (preview) => {
        seen.push({ ...preview, uploadsSoFar: w.uploads.length });
        return true;
      },
    });
    expect(result).toEqual({ ok: true, value: { mediaToken: 'm_1', url: 'https://cdn.example/m_1' } });
    expect(seen).toEqual([{ kind: 'image', size: png(1).byteLength, contentType: 'image/png', name: 'Item 1', uploadsSoFar: 0 }]);
    expect(w.uploads).toHaveLength(1);
  });

  it('sends nothing, and writes no intent, when the person says no', async () => {
    const { w, relay } = setup();
    const result = await relay.import(podItem(1), { confirm: () => false });
    expect(result).toEqual({ ok: false, error: 'declined' });
    expect(w.uploads).toHaveLength(0);
    expect(w.journal.log).not.toContain('begin');
  });

  it('chooses the upload by the sniffed type, whatever the pod declares or the item kind says', async () => {
    const { w, relay } = setup();
    w.files.set(2, mp4(2));
    const result = await relay.import(podItem(2, { kind: 'image', declaredType: 'image/png' }), yes);
    expect(result.ok).toBe(true);
    expect(w.uploads.map((upload) => upload.kind)).toEqual(['video']);
  });

  it('refuses bytes that are not an accepted type, and 3D files, without asking or uploading', async () => {
    const { w, relay } = setup();
    const confirm = vi.fn(() => true);
    w.files.set(2, textBytes());
    w.files.set(3, glb());
    expect(await relay.import(podItem(2, { declaredType: 'image/png' }), { confirm })).toEqual({ ok: false, error: 'unsupported-type' });
    expect(await relay.import(podItem(3, { kind: 'model3d' }), { confirm })).toEqual({ ok: false, error: 'no-hosted-path' });
    expect(confirm).not.toHaveBeenCalled();
    expect(w.uploads).toHaveLength(0);
  });

  it('reads at most the size ceiling', async () => {
    const { w, relay } = setup();
    w.files.set(2, new Uint8Array(w.ports.maxBytes + 1));
    expect(await relay.import(podItem(2), yes)).toEqual({ ok: false, error: 'too-large' });
    expect(w.uploads).toHaveLength(0);
  });

  it('maps a pod read that failed to a closed kind', async () => {
    const { relay } = setup();
    expect(await relay.import(podItem(9), yes)).toEqual({ ok: false, error: 'not-found' });
  });

  it('writes the intent before the upload starts, and sends nothing if it cannot', async () => {
    const { w, relay } = setup();
    await relay.import(podItem(1), yes);
    expect(w.uploads[0]?.sawIntent).toBe(true);

    const second = setup();
    second.w.journal.failBegin = true;
    expect(await second.relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'journal-unavailable' });
    expect(second.w.uploads).toHaveLength(0);
  });

  it('records the twin under the account the upload was made for, and tells the mirror\'s journal the pod item', async () => {
    const { w, relay } = setup();
    await relay.import(podItem(1), yes);
    expect(w.journal.entries.get(JSON.stringify([ACCOUNT.webId, ACCOUNT.username, ACCOUNT.host, await hex(png(1))]))).toEqual({
      state: 'done',
      descriptionUrl: 'https://pod.example/alice/library/2026/06/item-1',
      token: 'm_1',
    });
  });

  describe('is idempotent', () => {
    it('returns the recorded hosted item for the same bytes without asking or uploading again', async () => {
      const { w, relay } = setup();
      w.files.set(2, png(1)); // the same bytes under another description
      await relay.import(podItem(1), yes);
      const confirm = vi.fn(() => true);
      const again = await relay.import(podItem(2), { confirm });
      expect(again).toEqual({ ok: true, value: { mediaToken: 'm_1', url: 'https://cdn.example/m_1' } });
      expect(confirm).not.toHaveBeenCalled();
      expect(w.uploads).toHaveLength(1);
    });

    it('asks again and uploads again once the hosted copy is gone', async () => {
      const { w, relay } = setup();
      await relay.import(podItem(1), yes);
      w.hosted.clear();
      const again = await relay.import(podItem(1), yes);
      expect(again).toEqual({ ok: true, value: { mediaToken: 'm_2', url: 'https://cdn.example/m_2' } });
      expect(w.uploads).toHaveLength(2);
    });

    it('does not upload a second copy when the hosted side cannot say whether the first is still there', async () => {
      const { w, relay } = setup();
      await relay.import(podItem(1), yes);
      w.hostedState.lookup = 'unknown';
      expect(await relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'hosted-unavailable' });
      expect(w.uploads).toHaveLength(1);
    });

    it('shares one upload between concurrent imports of the same item', async () => {
      const { w, relay } = setup();
      let release!: () => void;
      w.hostedState.hold = new Promise<void>((resolve) => (release = resolve));
      const confirm = vi.fn(() => true);
      const a = relay.import(podItem(1), { confirm });
      const b = relay.import(podItem(1), { confirm });
      await vi.waitFor(() => expect(w.uploads).toHaveLength(1));
      release();
      const [first, second] = await Promise.all([a, b]);
      expect(first).toEqual(second);
      expect(first.ok).toBe(true);
      expect(w.uploads).toHaveLength(1);
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it('keeps sharing while one caller cancels, and stops only when every caller has', async () => {
      const { w, relay } = setup();
      let open!: () => void;
      w.readHold.gate = new Promise<void>((resolve) => (open = resolve));
      const one = new AbortController();
      const two = new AbortController();
      const a = relay.import(podItem(1), { ...yes, signal: one.signal });
      const b = relay.import(podItem(1), { ...yes, signal: two.signal });
      one.abort();
      expect(await a).toEqual({ ok: false, error: 'aborted' });
      open();
      expect((await b).ok).toBe(true);
      expect(w.uploads).toHaveLength(1);

      const next = setup();
      next.w.readHold.gate = new Promise<void>((resolve) => (open = resolve));
      const only = new AbortController();
      const c = next.relay.import(podItem(1), { ...yes, signal: only.signal });
      only.abort();
      open();
      expect(await c).toEqual({ ok: false, error: 'aborted' });
      await vi.waitFor(() => expect(next.w.reads).toBe(1));
      expect(next.w.uploads).toHaveLength(0);
    });
  });

  describe('stops cleanly', () => {
    it('on abort while the file is being read', async () => {
      const { w, relay } = setup();
      let open!: () => void;
      w.readHold.gate = new Promise<void>((resolve) => (open = resolve));
      const controller = new AbortController();
      const pending = relay.import(podItem(1), { ...yes, signal: controller.signal });
      controller.abort();
      open();
      expect(await pending).toEqual({ ok: false, error: 'aborted' });
      expect(w.uploads).toHaveLength(0);
    });

    it('on abort while the person is deciding', async () => {
      const { w, relay } = setup();
      const controller = new AbortController();
      const pending = relay.import(podItem(1), {
        signal: controller.signal,
        confirm: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 10)),
      });
      await vi.waitFor(() => expect(w.reads).toBe(1));
      controller.abort();
      expect(await pending).toEqual({ ok: false, error: 'aborted' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(w.uploads).toHaveLength(0);
    });

    it('on sign-out while the person is deciding', async () => {
      const { w, relay } = setup();
      const result = await relay.import(podItem(1), {
        confirm: () => {
          w.account.current = null;
          return true;
        },
      });
      expect(result).toEqual({ ok: false, error: 'not-signed-in' });
      expect(w.uploads).toHaveLength(0);
    });

    it('and sends nothing when the ArtCraft account changed while the person was deciding', async () => {
      const { w, relay } = setup();
      const result = await relay.import(podItem(1), {
        confirm: () => {
          w.account.current = OTHER;
          return true;
        },
      });
      expect(result).toEqual({ ok: false, error: 'account-changed' });
      expect(w.uploads).toHaveLength(0);
    });

    it('and sends nothing when the account changed while the intent was being written, and drops the intent', async () => {
      const { w, relay } = setup();
      const begin = w.journal.begin.bind(w.journal);
      w.journal.begin = async (account, entry) => {
        await begin(account, entry);
        w.account.current = OTHER;
      };
      expect(await relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'account-changed' });
      expect(w.uploads).toHaveLength(0);
      expect(w.journal.entries.size).toBe(0);
    });

    it('refuses to start without both accounts', async () => {
      const { w, relay } = setup();
      w.account.current = null;
      expect(await relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'not-signed-in' });
      expect(w.reads).toBe(0);
    });
  });

  it('never attributes an upload to another account: one that finishes after a switch is recorded for the account that made it', async () => {
    const { w, relay } = setup();
    let release!: () => void;
    w.hostedState.hold = new Promise<void>((resolve) => (release = resolve));
    const pending = relay.import(podItem(1), yes);
    await vi.waitFor(() => expect(w.uploads).toHaveLength(1));
    expect(w.uploads[0]?.account).toEqual(ACCOUNT);
    w.account.current = OTHER;
    release();
    expect(await pending).toEqual({ ok: false, error: 'account-changed' });
    expect(w.journal.log).toContain(`complete:${ACCOUNT.username}`);
    expect(w.journal.log).not.toContain(`complete:${OTHER.username}`);
  });

  it('keeps the intent when the upload fails, because a half-sent upload is still recognised by its bytes', async () => {
    const { w, relay } = setup();
    w.hostedState.uploadFails = true;
    expect(await relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'upload-failed' });
    expect([...w.journal.entries.values()].map((entry) => entry.state)).toEqual(['uploading']);
  });

  it('still returns the hosted item when only the final journal write failed, since the intent holds', async () => {
    const { w, relay } = setup();
    w.journal.failComplete = true;
    expect((await relay.import(podItem(1), yes)).ok).toBe(true);
    expect([...w.journal.entries.values()].map((entry) => entry.state)).toEqual(['uploading']);
  });

  it('says which items were imported, from the journal alone, and tells subscribers after a new import', async () => {
    const { w, relay } = setup();
    const onImported = vi.fn();
    relay.subscribe(onImported);
    expect(await relay.imported(podItem(1))).toBe(false);
    await relay.import(podItem(1), yes);
    expect(await relay.imported(podItem(1))).toBe(true);
    expect(await relay.imported(podItem(5))).toBe(false);
    expect(onImported).toHaveBeenCalledTimes(1);
    w.account.current = OTHER;
    expect(await relay.imported(podItem(1))).toBe(false);
  });
});
