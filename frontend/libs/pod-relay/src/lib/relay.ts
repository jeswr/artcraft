import type { PodAsset } from '@storyteller/pod-gallery';
import { podAssetDescriptionUrl } from '@storyteller/pod-gallery/relay';
import type {
  HostedItem,
  HostedKind,
  HostedPort,
  HostedRelay,
  ImportOptions,
  ImportPreview,
  ImportStage,
  RelayAccount,
  RelayErrorKind,
  RelayPorts,
  RelayResult,
} from './types.js';

/** The title sent (and shown before it is sent) is at most this long. */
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

/** Control characters and the characters that reorder or hide text. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
const UNSAFE_TITLE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁯﻿]/g;

/** The user-perceived characters of `text` (code points where `Intl.Segmenter` is missing). */
function graphemes(text: string): Iterable<string> {
  const Segmenter = (Intl as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter;
  if (!Segmenter) return text;
  return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
}

/**
 * At most `max` UTF-16 units of `text`, cut only between whole characters: never inside a surrogate
 * pair (which would send a lone surrogate) and, where the platform can tell, never inside an emoji
 * sequence or between a letter and its accents. A single character longer than the limit is cut by
 * code point.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const part of graphemes(text)) {
    if (out.length + part.length > max) break;
    out += part;
  }
  if (!out) {
    for (const point of text) {
      if (out.length + point.length > max) break;
      out += point;
    }
  }
  return `${out.trimEnd()}…`;
}

/** The title that is shown and then sent: the pod's name without control or direction characters, clipped. */
export function cleanTitle(name: string | null): string | null {
  if (!name) return null;
  const plain = name.replace(UNSAFE_TITLE_CHARACTERS, '').replace(/\s+/g, ' ').trim();
  if (!plain) return null;
  return clip(plain, PREVIEW_NAME_LENGTH);
}

/**
 * What can be uploaded, from the sniffed type; `null` for a type with no hosted upload (3D files).
 * MP4 and WebM hold sound on its own too, and their first bytes do not say which: only there does the
 * pod entry decide, as the hosted record does when the mirror copies such a file.
 */
function hostedKindOf(contentType: string, filedAs: PodAsset['kind']): HostedKind | null {
  const family = contentType.split('/')[0];
  if (family === 'video' && filedAs === 'audio') return 'audio';
  return family === 'image' || family === 'video' || family === 'audio' ? family : null;
}

function hostedItem(kind: HostedKind, mediaToken: string, found: Extract<Awaited<ReturnType<HostedPort['lookup']>>, { state: 'found' }>): HostedItem {
  return { mediaToken, url: found.url, kind, ...(found.thumbnailTemplate ? { thumbnailTemplate: found.thumbnailTemplate } : {}) };
}

/** One import in progress, shared by every caller asking for the same item. */
interface Shared {
  readonly promise: Promise<RelayResult<HostedItem>>;
  readonly controller: AbortController;
  waiters: number;
  readonly stageListeners: Set<(stage: ImportStage) => void>;
  stage: ImportStage | null;
  /** The upload request has been handed to the hosted client: cancelling can no longer promise nothing was sent. */
  sent: boolean;
  /** The hosted side answered the upload with its token: the file IS there. */
  uploaded: boolean;
}

/**
 * Builds the relay. Every dependency is a port, so it runs against fakes: the app wires the pod
 * library's loader, the hosted upload client and the mirror's journal in `relay-runtime.ts`.
 *
 * Order of an import, and why:
 *  1. read the item's own file and sniff it (nothing leaves the device);
 *  2. look the bytes' SHA-256 up in the journal: a recorded twin whose hosted item still exists is the answer;
 *  3. ask the person (`confirm`), with what will be sent (the type, the size and the exact title);
 *  4. under a lock shared by every window: look again (another window may have finished it), write the
 *     INTENT (hash, pod description and the upload's idempotency token) to the journal, and only then upload.
 *     The mirror reads the intent: a hosted item whose bytes hash to an open intent is adopted as the twin,
 *     never copied to the pod, even when the app dies before the token is recorded;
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
      for (const listener of [...shared.stageListeners]) {
        try {
          listener(next);
        } catch {
          // a caller's display bug is not an import failure
        }
      }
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
    // The type is found in the bytes, never taken from the pod's description (but see `hostedKindOf`).
    const sniffed = ports.sniff(new Uint8Array(await bytes.slice(0, SNIFF_BYTES).arrayBuffer()));
    if (!sniffed) return fail('unsupported-type');
    const kind = hostedKindOf(sniffed.contentType, asset.kind);
    if (!kind) return fail('no-hosted-path');
    const hash = await sha256(bytes);
    const afterHash = stop();
    if (afterHash) return afterHash;

    /** The recorded twin of these bytes, if its hosted item still exists. `forgotten` once a gone one was dropped. */
    const known = async (): Promise<{ ok: true; value: HostedItem } | { ok: false; error: RelayErrorKind } | null> => {
      let entry: Awaited<ReturnType<RelayPorts['journal']['find']>>;
      try {
        entry = await ports.journal.find(account, hash);
      } catch {
        return fail('journal-unavailable');
      }
      if (entry?.state !== 'done' || !entry.token) return null;
      const there = await ports.hosted.lookup(entry.token, signal);
      const afterLookup = stop();
      if (afterLookup) return afterLookup;
      if (there.state === 'found') return { ok: true, value: hostedItem(kind, entry.token, there) };
      if (there.state === 'unknown') return fail('hosted-unavailable');
      // The hosted copy was deleted: the twin is stale, and the person is asked again before it is sent again.
      // Only the entry for that token is forgotten: the answer may have come from a copy the mirror made,
      // and an open intent for the same bytes (an earlier upload whose answer was lost) must stay.
      try {
        await ports.journal.forget(account, hash, entry.token);
      } catch {
        return fail('journal-unavailable');
      }
      return null;
    };
    const already = await known();
    if (already) return already;

    stage('confirming');
    const title = cleanTitle(asset.name);
    const preview: ImportPreview = { kind, size: bytes.size, contentType: sniffed.contentType, name: title };
    let yes: boolean;
    try {
      yes = (await options.confirm(preview)) === true;
    } catch {
      yes = false;
    }
    const afterConfirm = stop();
    if (afterConfirm) return afterConfirm;
    if (!yes) return fail('declined');
    // Nothing is sent yet: the run may wait here for another window importing the same file.
    stage('starting');

    const upload = async (): Promise<RelayResult<HostedItem>> => {
      // Cancelled, signed out or switched account while waiting for the lock: stop before touching the
      // journal. The intent another window left open (an upload whose answer was lost) must stay.
      const queued = stop();
      if (queued) return queued;
      // Another window may have finished this while this one waited for the lock.
      const meanwhile = await known();
      if (meanwhile) return meanwhile;
      // The intent is on disk before a single byte leaves: no intent, no upload.
      stage('uploading');
      let uuid: string;
      let created: boolean;
      try {
        ({ uuid, created } = await ports.journal.begin(account, { sha256: hash, descriptionUrl }));
      } catch {
        return fail('journal-unavailable');
      }
      const beforeSend = halted();
      if (beforeSend) {
        // Nothing was sent by this run, so an intent it created must not linger and make the mirror hash
        // later downloads. One it reused belongs to an earlier attempt whose upload may have landed: kept.
        if (created) await ports.journal.forget(account, hash).catch(() => undefined);
        return fail(beforeSend);
      }
      // No await between the last account check and the call: the upload goes out as `account`.
      const send = kind === 'image' ? ports.hosted.uploadImage : kind === 'video' ? ports.hosted.uploadVideo : ports.hosted.uploadAudio;
      shared.sent = true;
      const uploaded = await send.call(ports.hosted, { blob: bytes, fileName: `pod-item${sniffed.extension}`, title, uuid, signal });
      // Past this point the file may be on ArtCraft's servers: the twin is recorded whatever happens next.
      if (!uploaded.ok) return fail(signal.aborted ? 'upload-may-finish' : 'upload-failed'); // the intent stays: a half-sent upload is still recognised by its bytes
      shared.uploaded = true;
      try {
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
        if (found.state !== 'found') return fail('uploaded-unconfirmed');
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // a subscriber's bug is not an import failure
          }
        }
        return { ok: true, value: hostedItem(kind, uploaded.token, found) };
      } catch {
        return fail('uploaded-unconfirmed');
      }
    };
    const lockKey = `pod-relay:${JSON.stringify([account.webId, account.username, account.host, hash])}`;
    return ports.lock ? ports.lock(lockKey, upload) : upload();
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
          sent: false,
          uploaded: false,
          // Filled just below: `run` needs the object it belongs to.
          promise: undefined as unknown as Promise<RelayResult<HostedItem>>,
        };
        (created as { promise: Promise<RelayResult<HostedItem>> }).promise = run(asset, account, options, created)
          // Only a failure while the file was being read is a read failure; one before the upload went out
          // (the lock, a journal adapter bug) is ArtCraft's own, and nothing was sent.
          .catch((): RelayResult<HostedItem> => fail(created.sent ? 'uploaded-unconfirmed' : created.stage === 'reading' ? 'read-failed' : 'unexpected'))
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
        // The shared import stops only when every caller has given up on it. A cancelled run is no longer
        // joined: a new request for the item starts its own.
        const onAbort = () => {
          mine.waiters--;
          if (mine.waiters <= 0) {
            mine.controller.abort();
            if (running.get(key) === mine) running.delete(key);
          }
          // Once the hosted side has answered with a token the file is there: not "may still arrive".
          finish(fail(mine.uploaded ? 'uploaded-unconfirmed' : mine.sent ? 'upload-may-finish' : 'aborted'));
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
