import { describe, expect, it, vi } from 'vitest';
import { cleanTitle, createHostedRelay } from './relay.js';
import { describeError } from './messages.js';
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
    expect(result).toEqual({ ok: true, value: { mediaToken: 'm_1', url: 'https://cdn.example/m_1', kind: 'image' } });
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

  it('sends sound kept in an MP4 as audio when the pod item is filed as audio, since the bytes cannot say', async () => {
    const { w, relay } = setup();
    w.files.set(2, mp4(2));
    const result = await relay.import(podItem(2, { kind: 'audio' }), yes);
    expect(result).toMatchObject({ ok: true, value: { kind: 'audio' } });
    expect(w.uploads.map((upload) => upload.kind)).toEqual(['audio']);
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
      expect(again).toEqual({ ok: true, value: { mediaToken: 'm_1', url: 'https://cdn.example/m_1', kind: 'image' } });
      expect(confirm).not.toHaveBeenCalled();
      expect(w.uploads).toHaveLength(1);
    });

    it('asks again and uploads again once the hosted copy is gone', async () => {
      const { w, relay } = setup();
      await relay.import(podItem(1), yes);
      w.hosted.clear();
      const again = await relay.import(podItem(1), yes);
      expect(again).toEqual({ ok: true, value: { mediaToken: 'm_2', url: 'https://cdn.example/m_2', kind: 'image' } });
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
        const intent = await begin(account, entry);
        w.account.current = OTHER;
        return intent;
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

  describe('after the upload has started', () => {
    it('hands the upload a signal that ends when the caller cancels, and says the file may still arrive', async () => {
      const { w, relay } = setup();
      w.hostedState.hold = new Promise<void>(() => undefined);
      const controller = new AbortController();
      const pending = relay.import(podItem(1), { ...yes, signal: controller.signal });
      await vi.waitFor(() => expect(w.uploads).toHaveLength(1));
      expect(w.uploads[0]?.input.signal?.aborted).toBe(false);
      controller.abort();
      expect(await pending).toEqual({ ok: false, error: 'upload-may-finish' });
      expect(w.uploads[0]?.input.signal?.aborted).toBe(true);
      // The intent stays, so the mirror still recognises the file if it did arrive.
      expect([...w.journal.entries.values()].map((entry) => entry.state)).toEqual(['uploading']);
    });

    it('does not say the file "may still arrive" when it was cancelled after the upload had been answered (review N8)', async () => {
      const { w, relay } = setup();
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const complete = w.journal.complete.bind(w.journal);
      w.journal.complete = async (account, entry) => {
        await gate;
        return complete(account, entry);
      };
      const controller = new AbortController();
      const stages: string[] = [];
      const pending = relay.import(podItem(1), { ...yes, signal: controller.signal, onStage: (stage) => stages.push(stage) });
      await vi.waitFor(() => expect(stages).toContain('recording'));
      controller.abort();
      expect(await pending).toEqual({ ok: false, error: 'uploaded-unconfirmed' });
      open();
    });

    it('reports a failure of its own before anything was sent as unexpected, not as a pod read failure (review N11)', async () => {
      const { w, relay } = setup();
      w.ports.lock = async () => {
        throw new Error('locks unavailable');
      };
      const result = await relay.import(podItem(1), yes);
      expect(result).toEqual({ ok: false, error: 'unexpected' });
      expect(describeError('unexpected')).toMatch(/Nothing was uploaded/);
      expect(describeError('unexpected')).not.toMatch(/pod/);
      expect(w.uploads).toHaveLength(0);
    });

    it('says it is getting ready, not uploading, between yes and the upload', async () => {
      const { relay } = setup();
      const stages: string[] = [];
      await relay.import(podItem(1), { ...yes, onStage: (stage) => stages.push(stage) });
      expect(stages).toEqual(['reading', 'checking', 'confirming', 'starting', 'uploading', 'recording']);
    });

    it('starts a fresh run when the person tries again after cancelling, instead of joining the cancelled one', async () => {
      const { w, relay } = setup();
      let release!: () => void;
      w.readHold.gate = new Promise<void>((resolve) => (release = resolve));
      const controller = new AbortController();
      const first = relay.import(podItem(1), { ...yes, signal: controller.signal });
      controller.abort();
      expect(await first).toEqual({ ok: false, error: 'aborted' });
      const second = relay.import(podItem(1), yes);
      release();
      expect((await second).ok).toBe(true);
    });

    it('reuses one idempotency token for every attempt of the same intent', async () => {
      const { w, relay } = setup();
      w.journal.failComplete = true; // the outcome is not recorded, so the next try finds only the intent
      await relay.import(podItem(1), yes);
      w.journal.failComplete = false;
      await relay.import(podItem(1), yes);
      expect(w.uploads).toHaveLength(2);
      expect(w.uploads[0]?.input.uuid).toBeTruthy();
      expect(w.uploads[1]?.input.uuid).toBe(w.uploads[0]?.input.uuid);
    });

    it('does not call a lost answer a refusal, nor promise that trying again is free', () => {
      expect(describeError('upload-failed')).toMatch(/did not confirm/);
      expect(describeError('upload-failed')).not.toMatch(/accept|twice/);
      expect(describeError('uploaded-unconfirmed')).toMatch(/was uploaded/);
      expect(describeError('upload-may-finish')).toMatch(/may/);
    });

    it('says the file was uploaded when the hosted item cannot be confirmed afterwards, and survives a throwing subscriber', async () => {
      const { w, relay } = setup();
      relay.subscribe(() => {
        throw new Error('listener bug');
      });
      const ok = await relay.import(podItem(1), yes);
      expect(ok.ok).toBe(true);
      w.files.set(2, png(2));
      w.hostedState.lookup = 'unknown';
      expect(await relay.import(podItem(2), yes)).toEqual({ ok: false, error: 'uploaded-unconfirmed' });
    });
  });

  it('sends exactly the title the confirmation showed: cleaned of control and direction characters, and clipped', async () => {
    const { w, relay } = setup();
    const name = `Fox\u0000\u202Egnp.exe\u200F ${'x'.repeat(200)}`;
    let shown: string | null | undefined;
    await relay.import(podItem(1, { name }), {
      confirm: (preview) => {
        shown = preview.name;
        return true;
      },
    });
    expect(shown).toBeTruthy();
    // eslint-disable-next-line no-control-regex -- the point of the check
    expect(shown).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(shown!.length).toBeLessThanOrEqual(81);
    expect(w.uploads[0]?.input.title).toBe(shown);
  });

  describe('two windows importing the same file (review N2)', () => {
    /** A Web Lock both windows share: the second runs only once the first has finished. */
    function mutex(arrivals: { count: number }) {
      let tail: Promise<void> = Promise.resolve();
      return async <T>(_key: string, work: () => Promise<T>): Promise<T> => {
        arrivals.count++;
        const before = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => (release = resolve));
        await before;
        try {
          return await work();
        } finally {
          release();
        }
      };
    }
    /** Window A's upload is in flight, then its answer is lost; window B waits for the lock meanwhile. */
    async function lostAnswerWhileBWaits(endB: (w: ReturnType<typeof world>, controller: AbortController) => void) {
      const w = world();
      w.files.set(1, png(1));
      const arrivals = { count: 0 };
      const lock = mutex(arrivals);
      const a = createHostedRelay({ ...w.ports, lock });
      const b = createHostedRelay({ ...w.ports, lock });
      let answer!: () => void;
      w.hostedState.hold = new Promise<void>((resolve) => (answer = resolve));
      w.hostedState.uploadFails = true;
      const first = a.import(podItem(1), yes);
      await vi.waitFor(() => expect(w.uploads).toHaveLength(1));
      const controller = new AbortController();
      const second = b.import(podItem(1), { ...yes, signal: controller.signal });
      await vi.waitFor(() => expect(arrivals.count).toBe(2)); // B is queued on the lock
      endB(w, controller);
      answer();
      expect(await first).toEqual({ ok: false, error: 'upload-failed' });
      return { w, second: await second };
    }

    it("does not delete the intent window A left open when window B is cancelled while it waits for the lock", async () => {
      const { w, second } = await lostAnswerWhileBWaits((_w, controller) => controller.abort());
      expect(second).toEqual({ ok: false, error: 'aborted' });
      expect(w.journal.log).toEqual(['begin']);
      expect([...w.journal.entries.values()].map((entry) => entry.state)).toEqual(['uploading']);
      expect(w.uploads).toHaveLength(1);
    });

    it("does not delete it either when the account changes while window B waits", async () => {
      const { w, second } = await lostAnswerWhileBWaits((world) => {
        world.account.current = OTHER;
      });
      expect(second).toEqual({ ok: false, error: 'account-changed' });
      expect(w.journal.log).not.toContain('forget');
      expect([...w.journal.entries.values()].map((entry) => entry.state)).toEqual(['uploading']);
    });

    it('keeps an intent it reused (not created) when the run is stopped right after writing it', async () => {
      const { w, relay } = setup();
      w.journal.entries.set(JSON.stringify([ACCOUNT.webId, ACCOUNT.username, ACCOUNT.host, await hex(png(1))]), { state: 'uploading', descriptionUrl: 'https://pod.example/alice/library/2026/06/item-1' });
      const begin = w.journal.begin.bind(w.journal);
      w.journal.begin = async (account, entry) => {
        const intent = await begin(account, entry);
        w.account.current = OTHER;
        return intent;
      };
      expect(await relay.import(podItem(1), yes)).toEqual({ ok: false, error: 'account-changed' });
      expect(w.journal.log).not.toContain('forget');
      expect(w.journal.entries.size).toBe(1);
    });
  });

  describe('clipping a long title (review N10)', () => {
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

    it('never splits a surrogate pair', () => {
      const title = cleanTitle(`${'a'.repeat(79)}😀tail`);
      expect(title).not.toMatch(loneSurrogate);
      expect(title).toBe(`${'a'.repeat(79)}…`);
    });

    it('keeps a flag or an accented letter whole, and stays within the limit', () => {
      // A flag is two code points; cutting between them would leave half a flag.
      const flag = '\u{1F1EC}\u{1F1E7}';
      const title = cleanTitle(`${'a'.repeat(78)}${flag}tail`) as string;
      expect(title).toBe(`${'a'.repeat(78)}…`);
      const accented = cleanTitle(`${'a'.repeat(79)}e\u0301tail`) as string;
      expect(accented).toBe(`${'a'.repeat(79)}…`);
      for (const text of [title, accented]) expect(text.length).toBeLessThanOrEqual(81);
    });

    it('cuts a single over-long character by code point, never to nothing', () => {
      const zalgo = `z${'\u0301'.repeat(200)}`;
      const title = cleanTitle(zalgo) as string;
      expect(title.length).toBeGreaterThan(1);
      expect(title.length).toBeLessThanOrEqual(81);
    });
  });

  it('takes the per-bytes lock around the upload, and returns what another window finished while it waited', async () => {
    const { w, relay } = setup();
    w.ports.lock = async (key, work) => {
      w.locks.push(key);
      // Another window finished the same import while this one waited for its turn.
      w.hosted.add('m_other');
      w.journal.entries.set(JSON.stringify([ACCOUNT.webId, ACCOUNT.username, ACCOUNT.host, await hex(png(1))]), { state: 'done', descriptionUrl: 'https://pod.example/alice/library/2026/06/item-1', token: 'm_other' });
      return work();
    };
    const result = await relay.import(podItem(1), yes);
    expect(w.locks).toHaveLength(1);
    expect(result).toEqual({ ok: true, value: { mediaToken: 'm_other', url: 'https://cdn.example/m_other', kind: 'image' } });
    expect(w.uploads).toHaveLength(0);
  });
});

describe('texts for an upload that may have arrived', () => {
  it('say where an upload shows (hidden from "All Assets" by default), as the success text does (review F4)', () => {
    for (const kind of ['upload-failed', 'upload-may-finish', 'uploaded-unconfirmed'] as const) {
      const text = describeError(kind);
      expect(text, kind).toMatch(/"Uploaded"/);
      expect(text, kind).toMatch(/"Show uploads"/);
    }
  });
});
