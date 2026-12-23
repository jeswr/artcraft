import { defaultSniff } from '@jeswr/pod-media-store';
import { type PodAsset, mintPodAssetRef } from '@storyteller/pod-gallery';
import { type PodMediaAddress, mintPodMediaAddress } from '@storyteller/pod-gallery/media';
import type { HostedKind, HostedPort, ImportEntry, RelayAccount, RelayJournal, RelayPorts, UploadInput } from './types.js';

export const ACCOUNT: RelayAccount = { webId: 'https://alice.example/profile/card#me', username: 'alice_hosted', host: 'https://api.example' };

export function png(seed = 0, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < size; i++) bytes[i] = (seed * 31 + i * 7) & 0xff;
  return bytes;
}

export function mp4(seed = 0): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  for (let i = 12; i < 32; i++) bytes[i] = (seed * 17 + i) & 0xff;
  return bytes;
}

export function mp3(): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
  return bytes;
}

export function glb(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 32, 0, 0, 0]);
  return bytes;
}

export const textBytes = (): Uint8Array => new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const fileOf = new WeakMap<PodMediaAddress, number>();

/** The pod item `n` of a test: its file is `files.get(n)`. */
export function podItem(n: number, overrides: Partial<PodAsset> = {}): PodAsset {
  const content = mintPodMediaAddress(`https://pod.example/alice/library/2026/06/item-${n}.png`);
  fileOf.set(content, n);
  return {
    ref: mintPodAssetRef(`https://pod.example/alice/library/2026/06/item-${n}`),
    kind: 'image',
    name: `Item ${n}`,
    description: null,
    prompt: null,
    createdAt: null,
    declaredType: 'image/png',
    modelForm: null,
    content,
    thumbnail: null,
    ...overrides,
  };
}

export const hex = async (bytes: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function memoryJournal() {
  const entries = new Map<string, ImportEntry>();
  const key = (a: RelayAccount, sha: string) => JSON.stringify([a.webId, a.username, a.host, sha]);
  const log: string[] = [];
  const uuids = new Map<string, string>();
  const journal: RelayJournal & { entries: typeof entries; log: string[]; failBegin: boolean; failComplete: boolean } = {
    entries,
    log,
    failBegin: false,
    failComplete: false,
    async find(a, sha) {
      return entries.get(key(a, sha));
    },
    async begin(a, entry) {
      log.push('begin');
      if (journal.failBegin) throw new Error('journal down');
      const k = key(a, entry.sha256);
      // One idempotency token per intent; a done entry is never replaced.
      if (!uuids.has(k)) uuids.set(k, `uuid-${uuids.size + 1}`);
      const created = entries.get(k) === undefined;
      if (entries.get(k)?.state !== 'done') entries.set(k, { state: 'uploading', descriptionUrl: entry.descriptionUrl });
      return { uuid: uuids.get(k) as string, created };
    },
    async complete(a, entry) {
      log.push(`complete:${a.username}`);
      if (journal.failComplete) throw new Error('journal down');
      entries.set(key(a, entry.sha256), { state: 'done', descriptionUrl: entry.descriptionUrl, token: entry.token });
    },
    async forget(a, sha, token) {
      log.push('forget');
      const entry = entries.get(key(a, sha));
      if (token !== undefined ? entry?.token === token : entry?.state === 'uploading' && entry.token === undefined) entries.delete(key(a, sha));
    },
    async importedDescriptions(a) {
      return new Set([...entries].filter(([k, v]) => k.startsWith(JSON.stringify([a.webId, a.username, a.host]).slice(0, -1)) && v.state === 'done').map(([, v]) => v.descriptionUrl));
    },
  };
  return journal;
}

export interface World {
  ports: RelayPorts;
  account: { current: RelayAccount | null };
  files: Map<number, Uint8Array>;
  journal: ReturnType<typeof memoryJournal>;
  uploads: { kind: HostedKind; input: UploadInput; account: RelayAccount | null; sawIntent: boolean }[];
  locks: string[];
  /** Tokens the hosted side has. */
  hosted: Set<string>;
  hostedState: { lookup: 'normal' | 'unknown'; uploadFails: boolean; hold: Promise<void> | null };
  reads: number;
  readHold: { gate: Promise<void> | null };
}

/** Ports over fakes. `files` maps a pod file address to its bytes. */
export function world(): World {
  const account: { current: RelayAccount | null } = { current: ACCOUNT };
  const files = new Map<number, Uint8Array>();
  const journal = memoryJournal();
  const hosted = new Set<string>();
  const state = { lookup: 'normal' as 'normal' | 'unknown', uploadFails: false, hold: null as Promise<void> | null };
  const uploads: World['uploads'] = [];
  const locks: string[] = [];
  const w: World = { account, files, journal, uploads, locks, hosted, hostedState: state, reads: 0, readHold: { gate: null }, ports: undefined as unknown as RelayPorts };
  let counter = 0;
  const upload = (kind: HostedKind): HostedPort['uploadImage'] =>
    async (input) => {
      const sawIntent = [...journal.entries.values()].some((entry) => entry.state === 'uploading');
      uploads.push({ kind, input, account: account.current, sawIntent });
      if (state.hold) {
        // A request that is cancelled while it waits ends without an answer.
        const cancelled = new Promise<'cancelled'>((resolve) => input.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true }));
        if ((await Promise.race([state.hold.then(() => 'answered' as const), cancelled])) === 'cancelled') return { ok: false };
      }
      if (state.uploadFails) return { ok: false };
      const token = `m_${++counter}`;
      hosted.add(token);
      return { ok: true, token };
    };
  w.ports = {
    account: () => account.current,
    maxBytes: 1024 * 1024,
    sniff: (head) => defaultSniff(head, {}),
    bytes: {
      async read(content, options) {
        w.reads++;
        if (w.readHold.gate) await w.readHold.gate;
        const found = files.get(fileOf.get(content) ?? -1);
        if (!found) return { ok: false, error: 'not-found' };
        if (found.byteLength > options.maxBytes) return { ok: false, error: 'too-large' };
        return { ok: true, value: { bytes: new Blob([found as BlobPart]) } };
      },
    },
    hosted: {
      uploadImage: upload('image'),
      uploadVideo: upload('video'),
      uploadAudio: upload('audio'),
      async lookup(token) {
        if (state.lookup === 'unknown') return { state: 'unknown' };
        return hosted.has(token) ? { state: 'found', url: `https://cdn.example/${token}` } : { state: 'gone' };
      },
    },
    journal,
    async lock(key, work) {
      locks.push(key);
      return work();
    },
  };
  return w;
}

