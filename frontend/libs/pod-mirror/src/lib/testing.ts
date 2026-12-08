import type { MediaStoreError, PendingDelete, PutInput, PutOutcome, ResumeEntryResult, Result } from '@jeswr/pod-media-store';
import { serializeAssetDocument } from '@jeswr/solid-creative-assets';
import type { EditDescription } from './assets-store.js';
import { BytesError, type FetchPublicBytes } from './bytes.js';
import { journalAccount, type LibraryReport, type OpenStore, type PodStorePort } from './mirror.js';
import type {
  HostedClient,
  HostedMediaFile,
  HostedPage,
  HostedPrompt,
  HostedResult,
  MirrorEventSource,
  MirrorSourceEvent,
  NetworkPort,
  SessionPort,
} from './types.js';

export const WEB_ID = 'https://alice.example/profile/card#me';
export const ACCOUNT = { webId: WEB_ID, username: 'alice_hosted' };
/** The account as the journal keys it: the hosted user on the fake hosted API origin. */
export const JOURNAL_ACCOUNT = journalAccount(ACCOUNT, 'https://api.example');
export const HOSTED_TOKEN_PREFIX = 'm_secrettoken';

export function png(seed = 0, size = 32): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < size; i++) bytes[i] = (seed * 31 + i * 7) & 0xff;
  return bytes;
}

export function mp4(seed = 0): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 0x20]);
  bytes.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4);
  for (let i = 12; i < 32; i++) bytes[i] = (seed * 17 + i) & 0xff;
  return bytes;
}

export function glb(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 32, 0, 0, 0]);
  return bytes;
}

export function ply(): Uint8Array {
  return new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nelement vertex 1\nend_header\n');
}

/** A version 4 SPZ header (`NGSP`, version 4, 32 bytes). */
export function spz(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x4e, 0x47, 0x53, 0x50, 4, 0, 0, 0]);
  return bytes;
}

export function wav(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
  return bytes;
}

export function hostedFile(n: number, overrides: Partial<HostedMediaFile> = {}): HostedMediaFile {
  const token = `${HOSTED_TOKEN_PREFIX}${n}`;
  return {
    token,
    media_type: 'png',
    media_class: 'image',
    maybe_prompt_token: null,
    maybe_original_filename: null,
    maybe_duration_millis: null,
    maybe_title: null,
    maybe_origin_model_type: null,
    origin: { maybe_model: null },
    media_links: { cdn_url: `https://cdn.example/files/${n}.png`, maybe_thumbnail_template: `https://cdn.example/thumbs/${n}/{WIDTH}.png` },
    // Newer items have larger numbers.
    created_at: new Date(Date.UTC(2026, 5, 1, 0, n)).toISOString(),
    ...overrides,
  };
}

export function hostedPrompt(token: string, overrides: Partial<HostedPrompt> = {}): HostedPrompt {
  return {
    token,
    created_at: '2026-06-01T00:00:00.000Z',
    maybe_positive_prompt: 'a red fox at sunset',
    maybe_negative_prompt: null,
    maybe_model_type: 'flux_pro_11',
    maybe_model_class: null,
    maybe_generation_provider: null,
    maybe_generation_mode: null,
    maybe_aspect_ratio: null,
    maybe_resolution: null,
    maybe_duration_seconds: null,
    maybe_strength: null,
    maybe_batch_count: null,
    maybe_generate_audio: null,
    maybe_style_name: null,
    maybe_frame_skip: null,
    maybe_context_images: null,
    ...overrides,
  };
}

export interface FakeHosted extends HostedClient {
  files: Map<string, HostedMediaFile>;
  prompts: Map<string, HostedPrompt>;
  calls: string[];
  /** Tokens whose lookup reports `unavailable`. */
  down: Set<string>;
  listDown: boolean;
  /** The batch lookup reports `unavailable`. */
  batchDown: boolean;
  user: string | null;
  host: string;
  /** Newest first unless a test reorders it. */
  listing: HostedMediaFile[];
}

export function fakeHosted(files: HostedMediaFile[] = []): FakeHosted {
  const hosted: FakeHosted = {
    files: new Map(files.map((f) => [f.token, f])),
    prompts: new Map(),
    calls: [],
    down: new Set(),
    listDown: false,
    batchDown: false,
    user: ACCOUNT.username,
    host: 'https://api.example',
    listing: [...files].sort((a, b) => b.created_at.localeCompare(a.created_at)),
    currentUsername: () => hosted.user,
    currentHost: () => hosted.host,
    async getMediaFiles(tokens) {
      hosted.calls.push(`batch:${tokens.length}`);
      if (hosted.batchDown) return { ok: false, kind: 'unavailable' };
      return { ok: true, value: tokens.map((t) => hosted.files.get(t)).filter((f): f is HostedMediaFile => f !== undefined) };
    },
    async getMediaFile(token) {
      hosted.calls.push(`file:${token}`);
      if (hosted.down.has(token)) return { ok: false, kind: 'unavailable' };
      const file = hosted.files.get(token);
      return file ? { ok: true, value: file } : { ok: false, kind: 'not-found' };
    },
    async getPrompt(token) {
      hosted.calls.push(`prompt:${token}`);
      if (hosted.down.has(token)) return { ok: false, kind: 'unavailable' };
      const prompt = hosted.prompts.get(token);
      return prompt ? { ok: true, value: prompt } : { ok: false, kind: 'not-found' };
    },
    async listUserMediaFiles(pageIndex, pageSize): Promise<HostedResult<HostedPage>> {
      hosted.calls.push(`list:${pageIndex}`);
      if (hosted.listDown) return { ok: false, kind: 'unavailable' };
      const items = hosted.listing.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
      return { ok: true, value: { items, totalPages: Math.max(1, Math.ceil(hosted.listing.length / pageSize)) } };
    },
  };
  return hosted;
}

export interface FakeStore extends PodStorePort {
  puts: PutInput<unknown>[];
  /** Everything handed to the store, serialisable, for leak checks. */
  seen: string[];
  removed: string[];
  withdrawn: string[];
  /** What `withdrawPending` answers. */
  withdrawResult: 'withdrawn' | 'none' | 'incomplete';
  /** What the store's `resumePending` asks the veto about, in order (the vetoes' answers are kept). */
  pendingDeletes: PendingDelete[];
  vetoes: (boolean | 'withdraw')[];
  /** Store calls made while a veto was open, as the real store answers them: `conflict` / `reentrant`. */
  reentered: string[];
  vetoOpen: boolean;
  /** Holds `resumePending` until it resolves. */
  resumeGate: Promise<void> | null;
  /** Description URLs whose copy the pod no longer has (404/410), or how a lookup fails otherwise. */
  missing: Set<string>;
  getFailure: MediaStoreError | null;
  gets: string[];
  /** What `probeLibrary` answers. */
  libraryProbe: 'ok' | 'missing' | 'unknown';
  attached: { url: string }[];
  exposure: 'private' | 'exposed' | 'unknown' | 'offline';
  /** Failures to hand out for the next puts, in order. */
  putFailures: MediaStoreError[];
  removeFailures: MediaStoreError[];
  attachFails: boolean;
  /** Descriptions this fake holds, by URL, for `update` (a test seeds them). */
  descriptions: Map<string, string>;
  /** Failures to hand out for the next updates, in order. */
  updateFailures: MediaStoreError[];
  updates: string[];
  /** Returned by `put` as `existed`. */
  existed: boolean;
  /** Link the thumbnail on put, as the real store does when it creates the description. */
  linkThumbnail: boolean;
  resumed: number;
  /** When set, every put answers with this description URL, as the real store does for identical bytes. */
  fixedUrl: string | null;
  /** What `exposureTarget()` says. */
  target: string | null;
  /** What `refusedSignIn()` says. */
  refused: boolean;
  /** What `ensureLibrary` reports as the library; null is "none, and the storage root is not safe". Defaults to the target. */
  library: string | null | undefined;
  ensured: number;
  gate: Promise<void> | null;
}

export function fakeStore(): FakeStore {
  let counter = 0;
  const store: FakeStore = {
    puts: [],
    seen: [],
    removed: [],
    withdrawn: [],
    withdrawResult: 'withdrawn',
    pendingDeletes: [],
    vetoes: [],
    reentered: [],
    vetoOpen: false,
    resumeGate: null,
    missing: new Set(),
    getFailure: null,
    gets: [],
    libraryProbe: 'ok',
    attached: [],
    exposure: 'private',
    putFailures: [],
    removeFailures: [],
    attachFails: false,
    descriptions: new Map(),
    updateFailures: [],
    updates: [],
    existed: false,
    linkThumbnail: true,
    resumed: 0,
    fixedUrl: null,
    target: 'https://pod.example/alice/creative-assets/',
    refused: false,
    gate: null,
    library: undefined,
    ensured: 0,
    async put(input) {
      const { bytes, signal: _signal, ...rest } = input as PutInput<unknown> & { bytes: Blob | Uint8Array };
      store.puts.push(input as PutInput<unknown>);
      store.seen.push(JSON.stringify({ ...rest, bytesLength: bytes instanceof Blob ? bytes.size : bytes.byteLength }));
      if (store.gate) await store.gate;
      const failure = store.putFailures.shift();
      if (failure) return { ok: false, error: failure };
      counter++;
      const hasThumb = Boolean(input.thumbnail);
      const outcome: PutOutcome = {
        descriptionUrl: store.fixedUrl ?? `https://pod.example/alice/creative-assets/2026/06/desc${counter}`,
        binaryUrl: `https://pod.example/alice/creative-assets/2026/06/bin${counter}.png`,
        thumbnailUrl: hasThumb && store.linkThumbnail ? `https://pod.example/alice/creative-assets/2026/06/desc${counter}-thumb.webp` : undefined,
        thumbnailMissing: hasThumb && !store.linkThumbnail,
        sha256: 'ab'.repeat(32),
        existed: store.existed,
      };
      const name = (input.description as { name?: string } | undefined)?.name;
      store.descriptions.set(
        outcome.descriptionUrl,
        await serializeAssetDocument(outcome.descriptionUrl, {
          kind: 'image',
          asset: { contentUrl: outcome.binaryUrl, encodingFormat: 'image/png', ...(name !== undefined ? { name } : {}) },
        }),
      );
      // A put that reports it adopted a copy written earlier writes nothing: it cannot bring back a deleted one.
      if (!store.existed) store.missing.delete(outcome.descriptionUrl);
      return { ok: true, value: outcome };
    },
    async attachThumbnail(url, input) {
      store.seen.push(JSON.stringify({ attach: url }));
      store.attached.push({ url });
      void input;
      if (store.attachFails) return { ok: false, error: { kind: 'failed', reason: 'storage' } };
      return { ok: true, value: undefined };
    },
    async update(url, mutate) {
      store.updates.push(url);
      const failure = store.updateFailures.shift();
      if (failure) return { ok: false, error: failure };
      if (store.missing.has(url)) return { ok: false, error: { kind: 'not-found', reason: 'storage' } };
      const body = store.descriptions.get(url) ?? '';
      const next = await mutate({ url, body, contentType: 'text/turtle' });
      if (next !== undefined) store.descriptions.set(url, typeof next === 'string' ? next : next.body);
      return { ok: true, value: {} };
    },
    async remove(url) {
      store.seen.push(JSON.stringify({ remove: url }));
      const failure = store.removeFailures.shift();
      if (failure) return { ok: false, error: failure };
      store.removed.push(url);
      store.missing.add(url);
      return { ok: true, value: undefined };
    },
    async withdrawPending(url) {
      store.withdrawn.push(url);
      return { ok: true, value: store.withdrawResult };
    },
    async probeLibrary() {
      return store.libraryProbe;
    },
    async get(url) {
      store.gets.push(url);
      if (store.getFailure) return { ok: false, error: store.getFailure };
      if (store.missing.has(url)) return { ok: false, error: { kind: 'not-found', reason: 'storage' } };
      const name = /schema:name "((?:[^"\\]|\\.)*)"/.exec(store.descriptions.get(url) ?? '')?.[1];
      return { ok: true, value: { value: { asset: name !== undefined ? { name: JSON.parse(`"${name}"`) as string } : {} } } };
    },
    exposureTarget: () => store.target,
    refusedSignIn: () => store.refused,
    async resumePending(options) {
      store.resumed++;
      if (store.resumeGate) await store.resumeGate;
      const entries: ResumeEntryResult[] = [];
      for (const entry of store.pendingDeletes) {
        store.vetoOpen = true;
        let answer: boolean | 'withdraw';
        try {
          answer = (await options?.shouldResume?.(entry)) ?? true;
        } finally {
          store.vetoOpen = false;
        }
        store.vetoes.push(answer);
        entries.push({ descriptionUrl: entry.descriptionUrl, outcome: answer === true ? 'completed' : 'skipped', ...(answer === true ? {} : { reason: answer === 'withdraw' ? 'withdrawn' : 'vetoed' }) } as ResumeEntryResult);
        if (answer === true) store.removed.push(entry.descriptionUrl), store.missing.add(entry.descriptionUrl);
      }
      const completed = entries.filter((e) => e.outcome === 'completed').length;
      return { ok: true, value: { completed, failed: 0, rejected: 0, skipped: entries.length - completed, entries } };
    },
    async ensureLibrary(): Promise<Result<LibraryReport>> {
      store.ensured++;
      if (store.exposure === 'offline') return { ok: false, error: { kind: 'offline', reason: 'storage' } };
      const url = store.library === undefined ? store.target : store.library;
      return { ok: true, value: { url, created: false, exposure: store.exposure, probed: url ?? 'https://pod.example/alice/' } };
    },
  };
  for (const name of ['put', 'attachThumbnail', 'update', 'remove', 'withdrawPending', 'get'] as const) {
    const real = store[name] as (...args: unknown[]) => Promise<unknown>;
    (store as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      if (!store.vetoOpen) return real.apply(store, args);
      store.reentered.push(name);
      return Promise.resolve({ ok: false, error: { kind: 'conflict', reason: 'reentrant' } });
    };
  }
  return store;
}

export interface FakeSession extends SessionPort {
  connected: boolean;
  set(connected: boolean): void;
}

export function fakeSession(connected = true): FakeSession {
  const listeners = new Set<() => void>();
  const session: FakeSession = {
    connected,
    isConnected: () => session.connected,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      session.connected = next;
      for (const listener of [...listeners]) listener();
    },
  };
  return session;
}

export interface FakeNetwork extends NetworkPort {
  online: boolean;
  set(online: boolean): void;
}

export function fakeNetwork(online = true): FakeNetwork {
  const listeners = new Set<() => void>();
  const network: FakeNetwork = {
    online,
    isOnline: () => network.online,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      network.online = next;
      for (const listener of [...listeners]) listener();
    },
  };
  return network;
}

export interface FakeEvents extends MirrorEventSource {
  emit(event: MirrorSourceEvent): void;
  readonly subscribers: number;
}

export function fakeEvents(): FakeEvents {
  const handlers = new Set<(event: MirrorSourceEvent) => void>();
  return {
    subscribe(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    emit(event) {
      for (const handler of [...handlers]) handler(event);
    },
    get subscribers() {
      return handlers.size;
    },
  };
}

export interface FakeBytes {
  fetch: FetchPublicBytes;
  urls: string[];
  /** URL to bytes. A missing URL is `unavailable`. */
  bodies: Map<string, Uint8Array | BytesError>;
}

export function fakeBytes(hosted?: FakeHosted): FakeBytes {
  const bodies = new Map<string, Uint8Array | BytesError>();
  const urls: string[] = [];
  const fake: FakeBytes = {
    urls,
    bodies,
    async fetch(url) {
      urls.push(url);
      const body = bodies.get(url);
      if (body instanceof BytesError) throw body;
      if (!body) throw new BytesError('gone');
      return new Blob([body as BlobPart]);
    },
  };
  if (hosted) {
    for (const file of hosted.files.values()) {
      const n = Number(file.token.replace(HOSTED_TOKEN_PREFIX, ''));
      bodies.set(file.media_links.cdn_url, png(n));
      bodies.set(`https://cdn.example/thumbs/${n}/512.png`, png(n + 100));
    }
  }
  return fake;
}

export type FakeOpen = OpenStore & { calls: number; fail: 'offline' | 'failed' | 'refused' | null; allowed: ((containerUrl: string) => boolean)[] };

export function openFake(store: PodStorePort | (() => PodStorePort)): FakeOpen {
  const open = (async (_signal: AbortSignal, options: { allowUnknownExposureFor: (containerUrl: string) => boolean }) => {
    open.calls++;
    open.allowed.push(options.allowUnknownExposureFor);
    if (open.fail) return { ok: false as const, reason: open.fail };
    return { ok: true as const, store: typeof store === 'function' ? store() : store };
  }) as unknown as FakeOpen;
  open.calls = 0;
  open.allowed = [];
  open.fail = null;
  return open;
}

/**
 * A stand-in for the model package's preserving `editAssetDocument`, for tests only: a narrow
 * text-level substitution of the `schema:name` literal in the serialised Turtle, so every other
 * line of the description is left exactly as it was. It answers `undefined` when the name is
 * already that value, as the real function does.
 */
export const fakePreservingEdit: EditDescription = async (_url, body, _contentType, patch) => {
  if (patch.thumbnail) return `${body}\n<#it> <https://schema.org/thumbnail> <${patch.thumbnail.contentUrl}>.\n`;
  if (patch.name === undefined) return undefined;
  const literal = /(schema:name )"((?:[^"\\]|\\.)*)"/;
  const found = literal.exec(body);
  if (!found) return undefined;
  if (patch.name === null) {
    // The name is the last statement of the node (`; schema:name "x".`) or sits between two.
    const last = body.replace(/;\s*schema:name "(?:[^"\\]|\\.)*"\./, '.');
    return last !== body ? last : body.replace(/\s*schema:name "(?:[^"\\]|\\.)*";/, '');
  }
  const next = JSON.stringify(patch.name);
  return found[2] === next.slice(1, -1) ? undefined : body.replace(literal, `$1${next}`);
};
