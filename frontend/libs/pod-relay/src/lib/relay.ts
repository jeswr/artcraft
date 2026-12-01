import type { PodAsset } from '@storyteller/pod-gallery';
import { podAssetDescriptionUrl } from '@storyteller/pod-gallery/media';
import type {
  HostedItem,
  HostedRelay,
  ImportOptions,
  ImportPreview,
  ImportStage,
  RelayAccount,
  RelayErrorKind,
  RelayPorts,
  RelayResult,
} from './types.js';

/** The preview shows at most this much of the item's name. */
export const PREVIEW_NAME_LENGTH = 80;

const SNIFF_BYTES = 4096;

const sameAccount = (a: RelayAccount, b: RelayAccount | null): boolean => b !== null && a.webId === b.webId && a.username === b.username && a.host === b.host;

const canonical = (url: string): string => {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
};

async function webCryptoSha256(bytes: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const fail = (error: RelayErrorKind): { ok: false; error: RelayErrorKind } => ({ ok: false, error });

/** One import in progress, shared by every caller asking for the same item. */
interface Shared {
  readonly promise: Promise<RelayResult<HostedItem>>;
  readonly controller: AbortController;
  waiters: number;
  readonly stageListeners: Set<(stage: ImportStage) => void>;
  stage: ImportStage | null;
}

/**
 * Builds the relay. Every dependency is a port, so it runs against fakes: the app wires the pod
 * library's loader, the hosted upload client and the mirror's journal in `relay-runtime.ts`.
 *
 * Order of an import, and why:
 *  1. read the item's own file and sniff it (nothing leaves the device);
 *  2. look the bytes' SHA-256 up in the journal: a recorded twin whose hosted item still exists is the answer;
 *  3. ask the person (`confirm`), with what will be sent;
 *  4. write the INTENT (hash + pod description) to the journal, and only then upload. The mirror reads
 *     the intent: a hosted item whose bytes hash to an open intent is adopted as the twin, never copied
 *     to the pod, even when the app dies before the token is recorded;
 *  5. record the twin (token <-> pod description) and look the hosted item up.
 */
export function createHostedRelay(ports: RelayPorts): HostedRelay {
  const sha256 = ports.sha256 ?? webCryptoSha256;
  const running = new Map<string, Shared>();
  const listeners = new Set<() => void>();

  async function run(asset: PodAsset, account: RelayAccount, options: ImportOptions, shared: Shared): Promise<RelayResult<HostedItem>> {
    const { signal } = shared.controller;
    const stage = (next: ImportStage) => {
      shared.stage = next;
      for (const listener of [...shared.stageListeners]) listener(next);
    };
    /** Why the import must stop now, if it must. */
    const halted = (): RelayErrorKind | null => {
      if (signal.aborted) return 'aborted';
      const now = ports.account();
      if (now === null) return 'not-signed-in';
      return sameAccount(account, now) ? null : 'account-changed';
    };
    const stop = (): { ok: false; error: RelayErrorKind } | null => {
      const reason = halted();
      return reason ? fail(reason) : null;
    };
    const descriptionUrl = canonical(podAssetDescriptionUrl(asset.ref));

    stage('reading');
    const read = await ports.bytes.read(asset.content, { maxBytes: ports.maxBytes, signal });
    const afterRead = stop();
    if (afterRead) return afterRead;
    if (!read.ok) {
      const map: Record<typeof read.error, RelayErrorKind> = {
        offline: 'offline',
        'sign-in': 'not-signed-in',
        forbidden: 'forbidden',
        'not-found': 'not-found',
        'too-large': 'too-large',
        busy: 'busy',
        aborted: 'aborted',
        failed: 'read-failed',
      };
      return fail(map[read.error]);
    }
    const bytes = read.value.bytes;
    if (bytes.size === 0) return fail('unsupported-type');
    if (bytes.size > ports.maxBytes) return fail('too-large');

    stage('checking');
    // The type is found in the bytes. What the pod's description says never picks the endpoint.
    const sniffed = ports.sniff(new Uint8Array(await bytes.slice(0, SNIFF_BYTES).arrayBuffer()));
    if (!sniffed) return fail('unsupported-type');
    const kind = sniffed.contentType.startsWith('image/') ? 'image' : sniffed.contentType.startsWith('video/') ? 'video' : null;
    if (!kind) return fail('no-hosted-path');
    const hash = await sha256(bytes);
    const afterHash = stop();
    if (afterHash) return afterHash;

    let known: Awaited<ReturnType<RelayPorts['journal']['find']>>;
    try {
      known = await ports.journal.find(account, hash);
    } catch {
      return fail('journal-unavailable');
    }
    if (known?.state === 'done' && known.token) {
      const there = await ports.hosted.lookup(known.token, signal);
      const afterLookup = stop();
      if (afterLookup) return afterLookup;
      if (there.state === 'found') return { ok: true, value: { mediaToken: known.token, url: there.url } };
      if (there.state === 'unknown') return fail('hosted-unavailable');
      // The hosted copy was deleted: the twin is stale, and the person is asked again before it is sent again.
      try {
        await ports.journal.forget(account, hash);
      } catch {
        return fail('journal-unavailable');
      }
    }

    stage('confirming');
    const preview: ImportPreview = { kind, size: bytes.size, contentType: sniffed.contentType, name: clip(asset.name) };
    let yes: boolean;
    try {
      yes = (await options.confirm(preview)) === true;
    } catch {
      yes = false;
    }
    const afterConfirm = stop();
    if (afterConfirm) return afterConfirm;
    if (!yes) return fail('declined');

    // The intent is on disk before a single byte leaves: no intent, no upload.
    stage('uploading');
    try {
      await ports.journal.begin(account, { sha256: hash, descriptionUrl });
    } catch {
      return fail('journal-unavailable');
    }
    const beforeSend = halted();
    if (beforeSend) {
      // Nothing was sent, so the intent must not linger and make the mirror hash later downloads.
      await ports.journal.forget(account, hash).catch(() => undefined);
      return fail(beforeSend);
    }
    // No await between the last account check and the call: the upload goes out as `account`.
    const send = kind === 'image' ? ports.hosted.uploadImage : ports.hosted.uploadVideo;
    const uploaded = await send.call(ports.hosted, { blob: bytes, fileName: `pod-item${sniffed.extension}`, title: asset.name });
    // Past this point the file is on ArtCraft's servers: the twin is recorded whatever happens next.
    if (!uploaded.ok) return fail('upload-failed'); // the intent stays: a half-sent upload is still recognised by its bytes

    stage('recording');
    
    try {
      await ports.journal.complete(account, { sha256: hash, descriptionUrl, token: uploaded.token });
    } catch {
      // The intent still protects the pod; only a later import cannot find the twin by token.
    }
    const now = ports.account();
    if (!sameAccount(account, now)) return fail(now === null ? 'not-signed-in' : 'account-changed');
    const found = await ports.hosted.lookup(uploaded.token);
    if (!sameAccount(account, ports.account())) return fail('account-changed');
    if (found.state !== 'found') return fail('hosted-unavailable');
    for (const listener of [...listeners]) listener();
    return { ok: true, value: { mediaToken: uploaded.token, url: found.url } };
  }

  return {
    import(asset, options) {
      const account = ports.account();
      if (account === null) return Promise.resolve(fail('not-signed-in'));
      if (options.signal?.aborted) return Promise.resolve(fail('aborted'));
      const key = JSON.stringify([account.webId, account.username, account.host, canonical(podAssetDescriptionUrl(asset.ref))]);
      let shared = running.get(key);
      if (!shared) {
        const controller = new AbortController();
        const created: Shared = {
          controller,
          waiters: 0,
          stageListeners: new Set(),
          stage: null,
          // Filled just below: `run` needs the object it belongs to.
          promise: undefined as unknown as Promise<RelayResult<HostedItem>>,
        };
        (created as { promise: Promise<RelayResult<HostedItem>> }).promise = run(asset, account, options, created)
          .catch((): RelayResult<HostedItem> => fail('read-failed'))
          .finally(() => {
            if (running.get(key) === created) running.delete(key);
          });
        running.set(key, created);
        shared = created;
      }
      const mine = shared;
      mine.waiters++;
      if (options.onStage) {
        mine.stageListeners.add(options.onStage);
        if (mine.stage) options.onStage(mine.stage);
      }
      return new Promise<RelayResult<HostedItem>>((resolve) => {
        let settled = false;
        const finish = (result: RelayResult<HostedItem>) => {
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener('abort', onAbort);
          if (options.onStage) mine.stageListeners.delete(options.onStage);
          resolve(result);
        };
        // The shared import stops only when every caller has given up on it.
        const onAbort = () => {
          mine.waiters--;
          if (mine.waiters <= 0) mine.controller.abort();
          finish(fail('aborted'));
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        void mine.promise.then((result) => {
          if (!settled) mine.waiters--;
          finish(result);
        });
      });
    },
    async imported(asset) {
      const account = ports.account();
      if (account === null) return false;
      try {
        return (await ports.journal.importedDescriptions(account)).has(canonical(podAssetDescriptionUrl(asset.ref)));
      } catch {
        return false;
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function clip(name: string | null): string | null {
  if (!name) return null;
  return name.length > PREVIEW_NAME_LENGTH ? `${name.slice(0, PREVIEW_NAME_LENGTH)}…` : name;
}
