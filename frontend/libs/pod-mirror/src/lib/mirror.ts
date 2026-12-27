import { backoffDelay } from './backoff.js';
import {
  type AttachThumbnailInput,
  type Current,
  defaultSniff,
  type ExposureState,
  type MediaStoreError,
  type PendingDelete,
  type PutInput,
  type PutOutcome,
  type ResumeSummary,
  type Result,
  type ShouldResume,
  type SerializedDescription,
  type Sniffer,
  type WithdrawResult,
} from '@jeswr/pod-media-store';
import { DEFAULT_MAX_BYTES } from './limits.js';
import { type EditDescription, type NameEditOutcome, nameMutation, type ThumbnailEditOutcome, thumbnailDryRun, thumbnailMutation } from './assets-store.js';
import { BytesError, blobHead, ByteBudget, type FetchPublicBytes } from './bytes.js';
import { type Baseline, canonicalUrl, type EditMarker, forgetStrayCopy, IMPORT_CLOCK_SKEW_MS, IMPORT_INTENT_MAX_AGE_MS, type ImportRun, type ImportTwin, type ItemMark, type JournalRecord, type MirrorJournal, noteStrayCopy, type RecordPatch } from './journal.js';
import { type AssetInput, type AssetKind, classify, type Expected, nameOf, parseDate, referenceTokens, thumbnailTemplateOf, thumbnailUrl, toAssetInput } from './mapping.js';
import type { MakeThumbnail, ThumbnailSource } from './make-thumbnail.js';
import type {
  FailureReason,
  HostedClient,
  HostedMediaFile,
  HostedPrompt,
  ImportStatus,
  ItemState,
  MirrorAccount,
  MirrorCounts,
  MirrorEventSource,
  MirrorNotice,
  MirrorSourceEvent,
  MirrorSummary,
  NetworkPort,
  NotCopiedItem,
  PauseReason,
  ReconcileResult,
  SessionPort,
  PodDeleteResult,
  SkipReason,
  VerifyResult,
} from './types.js';
import { UPDATE_LEFT_ALONE } from './types.js';

export { backoffDelay };

/** The part of `@jeswr/pod-media-store`'s store the mirror uses. */
export interface PodStorePort {
  put(input: PutInput<AssetInput>): Promise<Result<PutOutcome>>;
  attachThumbnail(descriptionUrl: string, input: AttachThumbnailInput): Promise<Result<unknown>>;
  /**
   * Conditional edit of a stored description: `mutate` is given the stored body and returns the new
   * one (or `undefined` to change nothing); on a lost race it is called again on the fresh body.
   */
  update(
    descriptionUrl: string,
    mutate: (current: Current) => Promise<SerializedDescription | undefined>,
    options?: { signal?: AbortSignal },
  ): Promise<Result<unknown>>;
  remove(descriptionUrl: string, signal?: AbortSignal): Promise<Result<void>>;
  /**
   * Forgets a delete the store recorded for this copy and has not finished, so a later
   * `resumePending` cannot carry it out: `withdrawn`, `none` (nothing was pending) or `incomplete`
   * (the description is already gone, so nothing can save the copy: whoever pairs with it must be
   * copied again). It deletes nothing in the pod.
   */
  withdrawPending(descriptionUrl: string, signal?: AbortSignal): Promise<Result<WithdrawResult>>;
  /**
   * Whether the library container answers, with the current session: `ok`, `missing` (the pod says
   * there is no library to read) or `unknown` (offline, refused, a server error). Reads only.
   */
  probeLibrary(signal?: AbortSignal): Promise<'ok' | 'missing' | 'unknown'>;
  /**
   * Reads one description. Used only by the verification pass, to ask whether a pod copy the
   * journal calls `saved` is still there. Nothing is written.
   */
  get(descriptionUrl: string, signal?: AbortSignal): Promise<Result<{ readonly value: { readonly asset: { readonly name?: string } } }>>;
  /**
   * Finishes the deletes the store journalled. `shouldResume` is asked immediately before each
   * destructive request; while it runs, any other store call on that copy fails `conflict` /
   * `reentrant`.
   */
  resumePending(options?: { signal?: AbortSignal; shouldResume?: ShouldResume }): Promise<Result<ResumeSummary>>;
  /**
   * Finds or creates the library and probes it, before anything is written. `url` is null when the
   * library does not exist and the storage root is not provably private: nothing was created.
   */
  ensureLibrary(signal?: AbortSignal): Promise<Result<LibraryReport>>;
  /** The container the exposure check is about: the library, or the storage root before it exists. */
  exposureTarget(): string | null;
  /**
   * True once the pod answered a request of this store (from its opening on) with 401: the pod did
   * not read it as the signed-in person. Optional: a port that cannot tell says nothing.
   */
  refusedSignIn?(): boolean;
}

/**
 * `refused`: the store could not be opened and the pod answered one of its requests with 401, so it
 * was not read as the signed-in person (see `PodStorePort.refusedSignIn`).
 */
export type OpenStoreResult = { ok: true; store: PodStorePort } | { ok: false; reason: 'offline' | 'failed' | 'refused' };
export interface LibraryReport {
  url: string | null;
  created: boolean;
  exposure: ExposureState;
  /** The container the probe was asked about. */
  probed: string;
}

export interface OpenStoreOptions {
  /**
   * Asked by the store, per container, when the probe cannot tell. True only for a container
   * the person confirmed (a child of a confirmed container counts).
   */
  allowUnknownExposureFor: (containerUrl: string) => boolean;
}
/** Builds the store from the session's fetch. Called again after every reconnect. */
export type OpenStore = (signal: AbortSignal, options: OpenStoreOptions) => Promise<OpenStoreResult>;

export interface PodMirrorOptions {
  account: MirrorAccount;
  journal: MirrorJournal;
  hosted: HostedClient;
  openStore: OpenStore;
  fetchPublicBytes: FetchPublicBytes;
  session: SessionPort;
  network?: NetworkPort;
  events?: MirrorEventSource;
  /** Told the few things worth interrupting the person for, each once (see `MirrorNotice`). */
  onNotice?: (notice: MirrorNotice) => void;
  sniff?: Sniffer;
  /** Hosted records that are intermediate system files (none are known from the model today). */
  isIntermediate?: (file: HostedMediaFile) => boolean;
  /**
   * Applies a changed name to a stored description without disturbing anything else in it (see
   * `EditDescription`). Without one, a changed title cannot reach the pod: such an item shows
   * "update failed" (`unsupported`) instead of being written some lossy way.
   */
  editDescription?: EditDescription;
  /**
   * Makes a small picture from an item's own bytes, for images and videos the hosted side has no
   * thumbnail for. It runs after the item is saved and never affects it. Without one, such an item
   * has no thumbnail.
   */
  makeThumbnail?: MakeThumbnail;
  concurrency?: number;
  /**
   * Bytes the upload step may hold at once, across items. The step (hash, then PUT) costs several
   * times a file's size, so `concurrency` alone does not bound memory. One item larger than this
   * still runs, alone.
   */
  maxBytesInFlight?: number;
  maxBytes?: number;
  maxThumbnailBytes?: number;
  /** Attempts after which a failure that might be a block (not an outage) becomes `failed`. */
  blockedAttempts?: number;
  /** Check journalled items against the hosted library this often; 0 turns it off. */
  verifyIntervalMs?: number;
  /** On start, verify only if the last pass was longer ago than this. */
  verifyOnStartAfterMs?: number;
  /** Items looked up in one hosted batch call during verification. */
  verifyChunk?: number;
  /** Wait between two pod lookups in the verification pass, so a large library is asked gently (0: none; the app sets it). */
  podCheckPaceMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  thumbnailDelaysMs?: readonly number[];
  pageSize?: number;
  maxReconcilePages?: number;
  /** Walk the listing again this often while running; 0 turns it off. */
  reconcileIntervalMs?: number;
  /** Wait before a `changed` event's walk, so a burst becomes one. */
  changedDebounceMs?: number;
  now?: () => number;
  random?: () => number;
}

interface Thumbnail {
  bytes: Blob;
  contentType: string;
}

type WorkKind = 'copy' | 'remove' | 'thumb' | 'edit';
interface Work {
  kind: WorkKind;
  due: number;
  seq: number;
  /** 0 for live items, 1 for the import's, 2 for making a missing thumbnail: lower is always taken first. */
  priority: number;
}

const DEFAULTS = {
  concurrency: 2,
  maxBytesInFlight: 32 * 1024 * 1024,
  /** Handed to the store as a Blob; the store reads it to hash it, and the fetch may buffer it again (see the README). */
  maxBytes: DEFAULT_MAX_BYTES,
  maxThumbnailBytes: 5 * 1024 * 1024,
  blockedAttempts: 3,
  verifyIntervalMs: 24 * 60 * 60_000,
  verifyOnStartAfterMs: 60 * 60_000,
  verifyChunk: 50,
  podCheckPaceMs: 0,
  baseDelayMs: 5_000,
  maxDelayMs: 15 * 60_000,
  thumbnailDelaysMs: [30_000, 120_000, 600_000, 3_600_000, 21_600_000] as readonly number[],
  pageSize: 100,
  maxReconcilePages: 100,
  reconcileIntervalMs: 0,
  changedDebounceMs: 1_500,
};

/** Failed downloads, with none ever working, after which the media host is called unreachable. */
const BLOCKED_AFTER_FAILURES = 6;

/** After this many failed attempts an item waits a day between tries instead of a quarter of an hour. */
const LONG_WAIT_AFTER = 12;
const LONG_WAIT_MS = 24 * 60 * 60_000;

/** This many different items in a row that the pod could not take mean the pod is down, not the items. */
const POD_DOWN_ITEMS = 3;
/** Items the pod does not have and nobody misses there: gone from ArtCraft too, or its own working files. */
const NOT_MISSED: ReadonlySet<SkipReason> = new Set(['hosted-deleted', 'intermediate']);
/** The most items `notCopied` names. */
const NOT_COPIED_LIMIT = 100;
const LEAVING_POD: ReadonlySet<string> = new Set(['removing', 'remove-failed']);
/** Failures of the pod rather than of the item: no longer a reason to wait once the pod works. */
const POD_FAILURES: ReadonlySet<string> = new Set(['store', 'offline']);

/** The same deterministic store failure this many times in a row ends an item until it is retried. */
const DETERMINISTIC_REPEATS = 3;
const DETERMINISTIC_REASONS: ReadonlySet<string> = new Set([
  'description-too-large',
  'invalid-input',
  'description-invalid',
  'description-unparseable',
  'not-a-document',
  'shard-title',
  'no-validator',
  'name-unavailable',
]);

/**
 * What a pod's "too big" answer means, from the store's reasons under kind `too-large`:
 * `insufficient-storage` (HTTP 507: the pod is full) and `payload-too-large` (HTTP 413: this one
 * body is too big, whatever the space). Any other reason (`storage`, from a store that does not
 * tell the two apart) is treated as one item refused, and two different items in a row are taken
 * for a full pod.
 */
export type PodRefusal = 'no-space' | 'item' | 'unclear';
export function podRefusal(error: MediaStoreError): PodRefusal | undefined {
  if (error.kind !== 'too-large') return undefined;
  switch (error.reason) {
    case 'insufficient-storage':
      return 'no-space';
    case 'payload-too-large':
      return 'item';
    case 'storage':
      return 'unclear';
    default:
      return undefined;
  }
}

/** Passes over the listing after the first, to catch items that slid past it while it was read. */
const CATCH_UP_PASSES = 3;

/**
 * Pod copies are named by content hash, so one copy (one description URL) can be reached from
 * several journal records, and a delete and a copy of the same bytes can race. Everything that
 * decides about, removes, or records a copy at one URL runs one at a time per URL: in this process
 * through a queue, and, where the Web Locks API exists (`navigator.locks`), across every window of
 * the app on this origin through a lock named by the URL. Without it, only this window is covered;
 * other devices are never covered (see the README).
 */
const copyLocks = new Map<string, Promise<void>>();
const COPY_LOCK_PREFIX = 'artcraft-pod-copy:';

interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}
function webLocks(): LockManagerLike | undefined {
  try {
    const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
    return typeof locks?.request === 'function' ? locks : undefined;
  } catch {
    return undefined;
  }
}

async function withCopyLock<T>(address: string, work: () => Promise<T>): Promise<T> {
  const url = canonicalUrl(address);
  const previous = copyLocks.get(url) ?? Promise.resolve();
  const run = previous.then(() => {
    const locks = webLocks();
    return locks ? locks.request(COPY_LOCK_PREFIX + url, work) : work();
  });
  const tail = run.then(() => undefined, () => undefined);
  copyLocks.set(url, tail);
  try {
    return await run;
  } finally {
    if (copyLocks.get(url) === tail) copyLocks.delete(url);
  }
}

/** When (a tick of `removalClock`) a pod copy was last deleted by a mirror here; bounded, oldest dropped first. */
const removedAt = new Map<string, number>();
let removalClock = 0;
const MAX_REMEMBERED_REMOVALS = 2048;
function noteRemoved(address: string): void {
  const url = canonicalUrl(address);
  removedAt.delete(url);
  removedAt.set(url, ++removalClock);
  if (removedAt.size > MAX_REMEMBERED_REMOVALS) removedAt.delete(removedAt.keys().next().value as string);
}

/** Times a put is repeated because a delete took the same copy while it was being written. */
const MAX_PUT_REPEATS = 3;

/** The most items the pod check may call missing before it stops and asks the person: max(5, 10% of those asked). */
function requeueCeiling(asked: number): number {
  return Math.max(5, Math.floor(asked * 0.1));
}
/** The pod check saves its place this often. */
const POD_CHECK_SAVE_EVERY = 25;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** How a failure is handled: wait and retry for ever, stop at once, or stop after this many attempts. */
/** What one pod check pass has learned: its answer per copy, and the name each copy carries. */
interface PodCheck {
  halted: boolean;
  answers: Map<string, 'present' | 'missing'>;
  names: Map<string, string>;
}

type Policy = 'transient' | 'terminal' | number;

/** The journal's account for a hosted user on one API origin. */
export function journalAccount(account: MirrorAccount, host: string): MirrorAccount {
  return { webId: account.webId, username: host ? `${account.username}|${host}` : account.username };
}

/** Copies the hosted library to the pod, one item at a time, and remembers how each went. */
export class PodMirror {
  /** The hosted username as the hosted side knows it; `o.account` carries it with the API origin, for the journal. */
  private readonly hostedUser: string;
  private readonly hostedHost: string;
  private readonly budget: ByteBudget;
  private readonly o: Required<Omit<PodMirrorOptions, 'network' | 'events' | 'onNotice' | 'isIntermediate' | 'sniff' | 'editDescription' | 'makeThumbnail'>> &
    Pick<PodMirrorOptions, 'network' | 'events' | 'onNotice' | 'isIntermediate' | 'editDescription' | 'makeThumbnail'> & { sniff: Sniffer };
  private readonly records = new Map<string, JournalRecord>();
  private readonly states = new Map<string, ItemState>();
  /** Tokens per pod description: several hosted items can share one copy. */
  private readonly pairings = new Map<string, Set<string>>();
  private readonly work = new Map<string, Work>();
  private readonly inflight = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly hints = new Map<string, HostedMediaFile>();
  /** The generation of the edit marker each running update started from. */
  private readonly editGen = new Map<string, number>();
  /** Hosted names seen for records that predate write-back, until the pod check can compare them with the pod's. */
  private readonly legacyNames = new Map<string, string>();
  private readonly deleted = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly savedListeners = new Set<(descriptionUrl: string) => void>();
  private readonly unsubscribers: (() => void)[] = [];
  private readonly confirmed = new Set<string>();

  private running = false;
  private forgotten = false;
  private seq = 0;
  private version = 0;
  private cachedSummary: MirrorSummary | null = null;
  private baseline: Baseline | undefined;
  private store: PodStorePort | null = null;
  private exposureOk = false;
  private blocked: 'exposed' | 'exposure-unknown' | 'storage-unsafe' | 'storage-refused' | null = null;
  /** The library container `ensureLibrary` reported; the only container that can be confirmed. */
  private libraryUrl: string | null = null;
  private target: string | null = null;
  private storeAttempts = 0;
  /** Items the pod failed on since it last answered (`notePodDown`), and the pause that follows when they are several. */
  private readonly podFailed = new Set<string>();
  private podDown = false;
  /** One item at a time, from the pause until something gets through. */
  private podTrial = false;
  /** The pod itself did not answer during this pause. */
  private podWasGone = false;
  /** Bumped when a pause ends another way, so a late answer about it is dropped. */
  private podDownRound = 0;
  private podDownWaits = 0;
  private podDownTimer: ReturnType<typeof setTimeout> | null = null;
  /** Requests the pod has left unanswered (or failed on) since it last worked, and which of the two the latest was. */
  private podMisses = 0;
  private podMissKind: 'silent' | 'failing' = 'silent';
  /** The person has been told about their first saved item, or had one before they could be. */
  private firstSavedTold = false;
  private resumed = false;
  /** Pod copies a put has returned for and that are not recorded yet: a pending delete of one is not carried out. */
  private readonly unrecorded = new Map<string, number>();
  private preparing: Promise<void> | null = null;
  private reconciling: Promise<ReconcileResult> | null = null;
  private verifying: Promise<VerifyResult> | null = null;
  private lifecycle: AbortController | null = null;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private prepareTimer: ReturnType<typeof setTimeout> | null = null;
  private changedTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setTimeout> | null = null;
  private verifyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly refusedItems = new Set<string>();
  private bytesEverOk = false;
  /** Downloads that have failed in a row, with none ever having worked on this install. */
  private byteFailures = 0;
  private importRun: ImportRun = { state: 'idle', walked: 0 };
  /** The last journal write failed (and none has worked since): deletes wait, and the summary says so. */
  private journalFailing = false;
  /** Another window upgraded the journal's database and this connection was closed: the app must be reloaded. */
  private journalClosed = false;
  private libraryMissing: { at: number; checked: number; tokens: string[] } | null = null;
  private importWalker: Promise<void> | null = null;
  private importTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly importWaiters: (() => void)[] = [];

  constructor(options: PodMirrorOptions) {
    this.o = {
      ...DEFAULTS,
      now: () => Date.now(),
      random: () => Math.random(),
      ...stripUndefined(options),
      sniff: options.sniff ?? defaultSniff,
    } as PodMirror['o'];
    // A journal is only ever used with the hosted API origin it was made for, so another
    // backend can never match an item.
    this.hostedUser = options.account.username;
    this.hostedHost = options.hosted.currentHost();
    this.o.account = journalAccount(options.account, this.hostedHost);
    this.budget = new ByteBudget(this.o.maxBytesInFlight);
  }

  /** Loads the journal, then begins copying whatever is pending. Does not wait for the copies. */
  async start(): Promise<void> {
    if (this.running || this.forgotten) return;
    this.running = true;
    this.lifecycle = new AbortController();
    this.resumed = false;
    const { account, journal } = this.o;
    const state = await journal.getAccountState(account);
    this.baseline = state?.baseline;
    this.bytesEverOk = state?.bytesEverOk === true;
    this.byteFailures = 0;
    this.firstSavedTold = state?.firstSavedTold === true;
    this.importRun = state?.import ? { ...state.import } : { state: 'idle', walked: 0 };
    // Stored by this build or an older one (which kept no list): only a list of tokens is kept.
    if (this.importRun.live !== undefined) {
      const live = Array.isArray(this.importRun.live) ? this.importRun.live.filter((token): token is string => typeof token === 'string') : [];
      if (live.length > 0) this.importRun.live = live;
      else delete this.importRun.live;
    }
    this.libraryMissing = state?.libraryMissing ? { ...state.libraryMissing } : null;
    this.confirmed.clear();
    for (const url of state?.confirmedPrivate ?? []) this.confirmed.add(url);
    this.records.clear();
    this.states.clear();
    this.pairings.clear();
    this.legacyNames.clear();
    for (let record of await journal.list(account)) {
      this.records.set(record.token, record);
      this.states.set(record.token, stateFromRecord(record));
      this.index(record);
      if (record.state === 'saved' && !record.twin) this.firstSavedTold = true;
      // An update that ended for want of an editor, or because a copy was shared, is tried again.
      if ((record.edit?.failed === 'unsupported' || record.edit?.failed === 'shared-copy') && this.o.editDescription) {
        const fresh = { ...record, edit: { ...(record.edit.gen !== undefined ? { gen: record.edit.gen } : {}), attempts: 0 } };
        this.records.set(record.token, fresh);
        this.states.set(record.token, stateFromRecord(fresh));
        void this.o.journal.update(this.o.account, record.token, { edit: fresh.edit }, this.o.now()).catch(() => undefined);
        record = fresh;
      }
      const renewed = this.renewed(record);
      if (renewed === 'forget') {
        this.unindex(record);
        this.records.delete(record.token);
        this.states.delete(record.token);
        void this.o.journal.remove(this.o.account, record.token).catch(() => undefined);
        continue;
      }
      if (renewed) {
        record = { ...record, ...renewed };
        this.records.set(record.token, record);
        this.states.set(record.token, stateFromRecord(record));
        void this.o.journal.update(this.o.account, record.token, renewed, this.o.now()).catch(() => undefined);
      }
      // A restart tries again at once: waiting out a backoff from a previous run helps nobody.
      this.schedule(record, true);
    }
    if (!this.running) return;
    this.unsubscribers.push(this.o.session.subscribe(() => this.onSessionChange()));
    if (this.o.network) this.unsubscribers.push(this.o.network.subscribe(() => this.onNetworkChange()));
    if (this.o.events) this.unsubscribers.push(this.o.events.subscribe((event) => this.onEvent(event)));
    this.journalClosed = false;
    const offClose = this.o.journal.onClose?.(() => this.onJournalClosed());
    if (offClose) this.unsubscribers.push(offClose);
    this.changed();
    void this.prepare().then(() => this.reconcile().catch(() => undefined));
    // The pod can only be asked once the store is open; `prepare` asks for a pass when it is.
    void this.verify(false, this.o.verifyOnStartAfterMs).catch(() => undefined);
    this.armInterval();
    this.armVerify();
    // A run that was going when the app closed goes on; one that was not never starts by itself.
    this.launchImport();
  }

  /**
   * What an earlier build ended for good and this one can do: audio is copied, larger files and
   * more file types are, and a saved item with no thumbnail gets one tried. `forget`: an item of an import the person cancelled is left for the
   * next import, like that run's other items that had not been copied.
   */
  private renewed(record: JournalRecord): RecordPatch | 'forget' | undefined {
    if (record.state === 'skipped' && record.lastError === 'audio-unsupported') {
      if (record.source === 'import' && this.importRun.state === 'cancelled') return 'forget';
      return { state: 'pending', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined };
    }
    if (record.state === 'skipped' && record.lastError === 'too-large' && (record.skippedOver ?? 0) < this.o.maxBytes) {
      if (record.source === 'import' && this.importRun.state === 'cancelled') return 'forget';
      return { state: 'pending', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined, skippedOver: undefined };
    }
    // Once per format generation: a file this build cannot recognise either is not downloaded again at every start.
    if (record.state === 'skipped' && record.lastError === 'unsupported-type' && (record.skippedFormats ?? 0) < FORMATS) {
      if (record.source === 'import' && this.importRun.state === 'cancelled') return 'forget';
      return { state: 'pending', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined, skippedFormats: undefined };
    }
    // Never for an item that came from the pod: its pod original is not this app's to change.
    if (this.o.makeThumbnail && record.state === 'saved' && !record.twin && (record.thumbnail ?? 'none') === 'none' && !record.thumbnailNone) {
      return { thumbnail: 'waiting', thumbnailTemplate: undefined, thumbnailAttempts: 0, thumbnailNextAt: undefined };
    }
    return undefined;
  }

  /** Stops copying and aborts what is in flight. The journal keeps every item's state. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const off of this.unsubscribers.splice(0)) off();
    this.lifecycle?.abort();
    for (const { controller } of this.inflight.values()) controller.abort();
    for (const timer of [this.pumpTimer, this.prepareTimer, this.changedTimer, this.intervalTimer, this.verifyTimer]) if (timer) clearTimeout(timer);
    this.pumpTimer = this.prepareTimer = this.changedTimer = this.intervalTimer = this.verifyTimer = null;
    this.endPodDown();
    this.wakeImport();
    await Promise.allSettled([...this.inflight.values()].map((entry) => entry.done));
    await Promise.allSettled([this.preparing, this.reconciling, this.verifying, this.importWalker]);
    this.store = null;
    this.exposureOk = false;
    this.changed();
  }

  /** Adds one hosted item (by its token) to the queue. Safe to call again for the same item. */
  async enqueue(token: string): Promise<void> {
    await this.admit(token, undefined);
  }

  /** Tries one failed (or backing-off) item again now, and lifts an exposure pause to re-check it. */
  async retry(token: string): Promise<void> {
    if (!(await this.retryOne(token))) return;
    this.recheck();
  }

  /** Tries every item that ended `failed` (or could not be removed, or had a bad date) again. */
  async retryAllFailed(): Promise<number> {
    let count = 0;
    for (const record of [...this.records.values()]) {
      const retryable = record.state === 'failed' || record.state === 'remove-failed' || (record.state === 'saved' && record.edit?.failed !== undefined && !UPDATE_LEFT_ALONE.has(record.edit.failed)) || (record.state === 'skipped' && record.lastError === 'bad-date');
      if (retryable && (await this.retryOne(record.token))) count++;
    }
    if (count > 0) this.recheck();
    return count;
  }

  /** Asks the pod again now: lifts an exposure pause, and does not wait out a pod that was not answering. */
  recheckExposure(): void {
    this.recheck();
  }

  /**
   * The person says the container the check was about is private, for a server whose rules the
   * check cannot read. Remembered per container and WebID; the store is then opened with the
   * explicit allow option. It never covers an `exposed` answer.
   */
  async confirmPrivate(): Promise<boolean> {
    // Never the storage root: only the library container the store reports.
    const library = this.libraryUrl;
    if (this.blocked !== 'exposure-unknown' || library === null) return false;
    this.confirmed.add(library);
    await this.o.journal.updateAccountState(this.o.account, { confirmedPrivate: [...this.confirmed] }).catch(() => undefined);
    this.recheck();
    return true;
  }

  /** Walks the hosted listing newest first and queues what is not yet journalled. */
  reconcile(): Promise<ReconcileResult> {
    if (!this.running) return Promise.resolve({ enqueued: 0, pages: 0, stoppedBy: 'not-running', orderUnverified: false });
    this.reconciling ??= this.walk().finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  /**
   * Two checks, each recorded on its own (`verifiedAt`, `podVerifiedAt`) and each run on start when
   * its last pass was over an hour ago (the pod one once the store is open), then at most once a
   * day (unless `force`): saved items the hosted side no longer lists are marked (their pod copy
   * stays until the person asks for it to go), and saved items whose pod copy the pod says is gone
   * are queued to be copied again. Neither ever deletes anything on its own.
   */
  verify(force = false, minGapMs = this.o.verifyIntervalMs): Promise<VerifyResult> {
    if (!this.running) return Promise.resolve({ checked: 0, flagged: 0, requeued: 0, stoppedBy: 'not-running' });
    // A request that comes while a pass runs waits for it and is then judged on its own (the
    // pass that just ended usually makes it "too soon"): the start pass cannot swallow the one
    // that follows the store opening.
    if (this.verifying) {
      const running = this.verifying;
      return running.then(() => this.verify(force, minGapMs), () => this.verify(force, minGapMs));
    }
    this.verifying = this.verifyPass(force, minGapMs).finally(() => {
      this.verifying = null;
    });
    return this.verifying;
  }

  /**
   * True when the person confirmed `url` (or a container above it) as private for a pod that cannot
   * say. The board copier passes this to its own store, so one confirmation covers both.
   */
  isExposureConfirmed(url: string): boolean {
    return this.isConfirmed(url);
  }

  stateOf(token: string): ItemState | undefined {
    return this.states.get(token);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The items that are not (or not up to date) in the pod and stay that way unless the person does something,
   * with why. 3D scenes have a list of their own, and items that are gone from ArtCraft or are its working
   * files are not missed. Names are asked from ArtCraft; one it does not give is null.
   */
  async notCopied(limit = NOT_COPIED_LIMIT): Promise<NotCopiedItem[]> {
    const found: NotCopiedItem[] = [];
    for (const [token, state] of this.states) {
      if (found.length >= limit) break;
      if (state.kind === 'skipped' ? !(state.reason === 'scene' || NOT_MISSED.has(state.reason)) : state.kind === 'failed' || state.kind === 'remove-failed' || (state.kind === 'saved' && state.updateFailed !== undefined)) found.push({ token, name: null, createdAt: null, state });
    }
    const files = new Map<string, HostedMediaFile>();
    for (let i = 0; i < found.length; i += this.o.verifyChunk) {
      if (!this.sameIdentity()) break;
      const tokens = found.slice(i, i + this.o.verifyChunk).map((item) => item.token);
      const got = await this.o.hosted.getMediaFiles(tokens, this.lifecycle?.signal).catch(() => undefined);
      if (got?.ok) for (const file of got.value) files.set(file.token, file);
    }
    return found.map((item) => {
      const file = files.get(item.token);
      return file ? { ...item, name: nameOf(file) ?? null, createdAt: parseDate(file.created_at)?.toISOString() ?? null } : item;
    });
  }

  /** Called with the description's address each time an item has just been saved to the pod. */
  onSaved(listener: (descriptionUrl: string) => void): () => void {
    this.savedListeners.add(listener);
    return () => void this.savedListeners.delete(listener);
  }

  /** A snapshot that is the same object until something visible changes. */
  summary(): MirrorSummary {
    if (this.cachedSummary?.version === this.version) return this.cachedSummary;
    const counts: MirrorCounts = { saved: 0, pending: 0, failed: 0, skipped: 0, removing: 0, updating: 0, updateFailed: 0, updateNotCopied: 0 };
    let gone = 0;
    let goneKept = 0;
    for (const record of this.records.values()) if (record.state === 'saved' && record.goneFromArtcraft) {
      gone++;
      if (!wroteCopy(record)) goneKept++;
    }
    for (const state of this.states.values()) {
      if (state.kind === 'saved') {
        counts.saved++;
        if (state.update) counts.updating++;
        if (state.updateFailed) counts[UPDATE_LEFT_ALONE.has(state.updateFailed) ? 'updateNotCopied' : 'updateFailed']++;
      }
      else if (state.kind === 'pending') counts.pending++;
      else if (state.kind === 'failed' || state.kind === 'remove-failed') counts.failed++;
      else if (state.kind === 'skipped') {
        counts.skipped++;
        if (state.reason === 'scene') counts.projects = (counts.projects ?? 0) + 1;
        else if (NOT_MISSED.has(state.reason)) counts.notMissed = (counts.notMissed ?? 0) + 1;
      }
      else counts.removing++;
    }
    const paused = this.pauseReason();
    const waiting = counts.pending + counts.removing + counts.updating > 0;
    // Only while something waits for the pod: with nothing to do nobody asks it, and an old answer says nothing.
    const trouble = this.podMisses > 0 && (paused === 'store-unavailable' || (paused === null && waiting));
    this.cachedSummary = {
      version: this.version,
      running: this.running,
      paused,
      exposureTarget: paused === 'exposed' || paused === 'exposure-unknown' || paused === 'storage-unsafe' || paused === 'storage-refused' ? this.target : null,
      counts,
      import: this.importStatus(),
      goneFromArtcraft: gone,
      ...(goneKept > 0 ? { goneButKept: goneKept } : {}),
      ...(this.podDown && this.stopReason() === null ? { waitsForPod: true as const } : {}),
      ...(trouble ? { podTrouble: this.podMisses > 1 ? this.podMissKind : ('waiting' as const) } : {}),
      journalUnavailable: this.journalFailing,
      libraryMissing: this.libraryMissing ? { missing: this.libraryMissing.tokens.length, checked: this.libraryMissing.checked } : null,
      mediaHostBlocked: this.mediaHostBlocked(),
    };
    return this.cachedSummary;
  }

  /** Stops, and purges this account's journal records, state and pending deletes. */
  async forgetAccount(): Promise<void> {
    this.forgotten = true;
    await this.stop();
    await this.o.journal.forgetAccount(this.o.account);
    this.records.clear();
    this.states.clear();
    this.pairings.clear();
    this.work.clear();
    this.hints.clear();
    this.deleted.clear();
    this.importRun = { state: 'idle', walked: 0 };
    this.libraryMissing = null;
    this.changed();
  }

  /** Resolves when nothing is in flight, preparing or reconciling (work waiting on a timer does not count). */
  async idle(): Promise<void> {
    for (;;) {
      const pending = [...this.inflight.values()].map((entry) => entry.done);
      if (this.preparing) pending.push(this.preparing);
      if (this.reconciling) pending.push(this.reconciling.then(() => undefined, () => undefined));
      if (this.verifying) pending.push(this.verifying.then(() => undefined, () => undefined));
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  // ---- intake -------------------------------------------------------------------------

  private async admit(token: string, hint: HostedMediaFile | undefined, skipped?: SkipReason, source?: 'import'): Promise<boolean> {
    if (this.forgotten || typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return false;
    const now = this.o.now();
    const fresh: JournalRecord = {
      ...this.o.account,
      token,
      state: skipped ? 'skipped' : 'pending',
      attempts: 0,
      ...(skipped ? { lastError: skipped } : {}),
      ...(source ? { source } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const { record, created } = await this.o.journal.create(fresh);
    // A delete that came in for a copy still in flight must survive a duplicate "added" event.
    if (created) this.deleted.delete(token);
    if (!created && this.records.has(token)) return false;
    this.records.set(token, record);
    this.states.set(token, stateFromRecord(record));
    this.index(record);
    if (hint) this.hints.set(token, hint);
    this.schedule(record);
    this.changed();
    this.pump();
    return created;
  }

  /**
   * A journal row this running mirror does not hold yet, met by a walk: one written by another writer
   * since it started. True when there is a row (the walk skips the token), false when there is none.
   * Only an import twin the relay recorded (`recordImportTwin`) is taken into memory, as a start would
   * load it, so it counts now and not only after a restart (webview R8-3: an imported item's bytes ARE
   * on the pod, the original, so it counts as saved). Any other row is another window's mirror's work
   * and is left to it, so two windows do not both copy the item. Nothing is loaded once the account
   * is being forgotten.
   */
  private loadRow(record: JournalRecord | undefined): boolean {
    if (!record) return false;
    if (this.forgotten || !record.twin || this.records.has(record.token)) return true;
    this.records.set(record.token, record);
    this.states.set(record.token, stateFromRecord(record));
    this.index(record);
    this.schedule(record);
    this.changed();
    this.pump();
    return true;
  }

  private onEvent(event: MirrorSourceEvent): void {
    if (event.type === 'added') for (const token of event.tokens) void this.admit(token, undefined).catch(() => undefined);
    else if (event.type === 'edited') {
      // Same rule as a delete: only the hosted user and API origin this mirror belongs to.
      if (this.sameIdentity()) void this.markEdited(event.token).catch(() => undefined);
    } else if (event.type === 'deleted') {
      // Only a delete the person made in this app, for the hosted user and API origin this
      // mirror belongs to, takes a pod copy with it.
      if (this.sameIdentity()) void this.onHostedDeleted(event.token).catch(() => undefined);
    }
    else {
      if (this.changedTimer) clearTimeout(this.changedTimer);
      this.changedTimer = setTimeout(() => {
        this.changedTimer = null;
        void this.reconcile().catch(() => undefined);
      }, this.o.changedDebounceMs);
    }
  }

  /**
   * The newest hosted item (by the hosted server's own creation time) when the account first
   * connected, or "empty". Everything newer is the mirror's business; everything older is not.
   * No local clock is involved.
   */
  private async ensureBaseline(): Promise<Baseline | undefined> {
    if (this.baseline) return this.baseline;
    if (!this.canTalk()) return undefined;
    const signal = this.lifecycle?.signal;
    const listed = await this.o.hosted.listUserMediaFiles(0, this.o.pageSize, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
    if (!listed.ok) return undefined;
    let found: Baseline | undefined;
    if (listed.value.items.length === 0) found = { kind: 'empty' };
    else {
      let newest: ItemMark | undefined;
      for (const file of listed.value.items) {
        const at = parseDate(file.created_at)?.getTime();
        if (at !== undefined && (!newest || at > newest.createdAt)) newest = { token: file.token, createdAt: at };
      }
      if (newest) found = { kind: 'item', ...newest };
    }
    if (!found || !this.running) return undefined;
    this.baseline = await this.o.journal.ensureBaseline(this.o.account, found);
    return this.baseline;
  }

  /**
   * A walk stops only at the last completed walk's newest item, or at the connect baseline.
   * Journalled items inside that range are skipped, never an end: a typed event can journal
   * the newest item while older ones are still unseen. An interrupted walk is not resumed
   * from a page: the next one starts from the newest item again (listing is cheap, a gap is not),
   * and the mark moves only when a walk ran all the way down.
   */
  private async walk(): Promise<ReconcileResult> {
    const result: ReconcileResult = { enqueued: 0, pages: 0, stoppedBy: 'end', orderUnverified: false };
    const { journal, account } = this.o;
    const signal = this.lifecycle?.signal;
    const baseline = await this.ensureBaseline();
    if (!baseline) return { ...result, stoppedBy: this.running ? 'hosted-unavailable' : 'not-running' };
    const state = await journal.getAccountState(account);
    const mark = state?.mark;
    const baselineItem = baseline.kind === 'item' ? baseline : undefined;
    const boundary = Math.max(mark?.createdAt ?? Number.NEGATIVE_INFINITY, baselineItem?.createdAt ?? Number.NEGATIVE_INFINITY);
    let previous = Number.POSITIVE_INFINITY;
    let newest: ItemMark | undefined;

    const finish = async (stoppedBy: ReconcileResult['stoppedBy']): Promise<ReconcileResult> => {
      const complete = stoppedBy === 'mark' || stoppedBy === 'baseline' || stoppedBy === 'end';
      if (complete && newest) await journal.updateAccountState(account, { mark: newest }).catch(() => undefined);
      return { ...result, stoppedBy };
    };

    for (let page = 0; page < this.o.maxReconcilePages; page++) {
      if (!this.running) return finish('not-running');
      if (!this.canTalk()) return finish('hosted-unavailable');
      const listed = await this.o.hosted.listUserMediaFiles(page, this.o.pageSize, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
      if (!listed.ok) return finish('hosted-unavailable');
      result.pages++;
      const { items, totalPages } = listed.value;
      if (items.length === 0) return finish('end');
      for (const file of items) {
        const created = parseDate(file.created_at)?.getTime();
        if (created !== undefined) {
          if (created > previous) result.orderUnverified = true;
          previous = created;
        }
      }
      for (const file of items) {
        if (!this.running) return finish('not-running');
        const created = parseDate(file.created_at)?.getTime();
        if (!newest && created !== undefined) newest = { token: file.token, createdAt: created };
        if (!result.orderUnverified) {
          if (mark && file.token === mark.token) return finish('mark');
          if (baselineItem && file.token === baselineItem.token) return finish('baseline');
        }
        if (this.records.has(file.token)) continue;
        if (this.loadRow(await journal.get(account, file.token))) continue;
        if (created === undefined) {
          // A date that cannot be read must not let the item bypass the baseline, or be lost.
          if (await this.admit(file.token, undefined, 'bad-date')) result.enqueued++;
          continue;
        }
        if (created < boundary && !result.orderUnverified) return finish(mark && mark.createdAt >= (baselineItem?.createdAt ?? Number.NEGATIVE_INFINITY) ? 'mark' : 'baseline');
        if (created < boundary) continue;
        if (await this.admit(file.token, file)) result.enqueued++;
      }
      if (totalPages !== null && page + 1 >= totalPages) return finish('end');
    }
    return finish('page-cap');
  }

  private armInterval(): void {
    if (!this.running || this.o.reconcileIntervalMs <= 0) return;
    this.intervalTimer = setTimeout(() => {
      void this.reconcile().catch(() => undefined).finally(() => this.armInterval());
    }, this.o.reconcileIntervalMs);
  }

  private armVerify(): void {
    if (!this.running || this.o.verifyIntervalMs <= 0) return;
    this.verifyTimer = setTimeout(() => {
      void this.verify().catch(() => undefined).finally(() => this.armVerify());
    }, this.o.verifyIntervalMs);
  }

  // ---- copy my existing library -----------------------------------------------------------

  /**
   * How many items the hosted library holds, when two cheap calls can say (the first and the
   * last page). Null when it cannot be known now.
   */
  async estimateImport(): Promise<{ total: number | null }> {
    if (!this.canTalk()) return { total: null };
    const signal = this.lifecycle?.signal;
    const size = this.o.pageSize;
    const first = await this.o.hosted.listUserMediaFiles(0, size, signal).catch(() => undefined);
    if (!first?.ok) return { total: null };
    const pages = first.value.totalPages;
    if (pages === null) return { total: first.value.items.length < size ? first.value.items.length : null };
    if (pages <= 1) return { total: first.value.items.length };
    const last = await this.o.hosted.listUserMediaFiles(pages - 1, size, signal).catch(() => undefined);
    return { total: last?.ok ? (pages - 1) * size + last.value.items.length : null };
  }

  /**
   * Starts walking the whole hosted library, past the connect baseline, handing every item the
   * journal does not know to the same queue. Items already copied or skipped are left alone.
   * An earlier cancelled or finished run starts again from the first page.
   */
  async startImport(total: number | null = null): Promise<boolean> {
    if (!this.running || this.forgotten) return false;
    if (this.importRun.state === 'running') return true;
    if (this.importRun.state === 'paused') return this.resumeImport();
    this.importRun = { state: 'running', walked: 0, total, startedAt: this.o.now(), cursor: { page: 0 } };
    await this.saveImport();
    this.launchImport();
    return true;
  }

  /**
   * Stops the run: the listing is no longer read and no further import item starts copying.
   * Items already past the point of being uploaded finish; the rest wait, `pending`, and resume
   * goes on from the cursor.
   */
  async pauseImport(): Promise<void> {
    if (this.importRun.state !== 'running') return;
    this.importRun = { ...this.importRun, state: 'paused' };
    delete this.importRun.pausedBy;
    await this.saveImport();
    this.wakeImport();
  }

  async resumeImport(): Promise<boolean> {
    if (!this.running || this.importRun.state !== 'paused') return false;
    this.importRun = { ...this.importRun, state: 'running' };
    delete this.importRun.pausedBy;
    await this.saveImport();
    this.launchImport();
    this.pump();
    return true;
  }

  /**
   * Stops for good. Copies already made stay; items of this run that have not started are
   * dropped from the journal, so a later run picks them up again.
   */
  async cancelImport(): Promise<void> {
    if (this.importRun.state !== 'running' && this.importRun.state !== 'paused') return;
    this.importRun = { ...this.importRun, state: 'cancelled', finishedAt: this.o.now() };
    delete this.importRun.pausedBy;
    delete this.importRun.cursor;
    await this.saveImport();
    this.wakeImport();
    for (const record of [...this.records.values()]) {
      if (record.source === 'import' && record.state === 'pending' && !this.inflight.has(record.token)) await this.dropRecord(record.token);
    }
  }

  private mediaHostBlocked(): boolean {
    return !this.bytesEverOk && this.byteFailures >= BLOCKED_AFTER_FAILURES && this.pauseReason() === null;
  }

  private importStatus(): ImportStatus {
    const status: ImportStatus = {
      state: this.importRun.state,
      pausedBy: this.importRun.pausedBy ?? null,
      walked: this.importRun.walked,
      total: this.importRun.total ?? null,
      queued: typeof this.importRun.queued === 'number' && Number.isFinite(this.importRun.queued) ? this.importRun.queued : 0,
      saved: 0,
      skipped: 0,
      failed: 0,
      pending: 0,
      startedAt: this.importRun.startedAt ?? null,
      finishedAt: this.importRun.finishedAt ?? null,
    };
    for (const record of this.importRecords()) {
      if (record.state === 'saved') status.saved++;
      else if (record.state === 'skipped') status.skipped++;
      else if (record.state === 'failed' || record.state === 'remove-failed') status.failed++;
      else status.pending++;
    }
    return status;
  }

  /**
   * The records of what this run queued: its own import items, and the newer items it queued as
   * live work. A record that is gone (the item was deleted in ArtCraft) is no longer counted.
   */
  private *importRecords(): Generator<JournalRecord> {
    for (const record of this.records.values()) if (record.source === 'import') yield record;
    for (const token of this.importRun.live ?? []) {
      const record = this.records.get(token);
      if (record && record.source !== 'import') yield record;
    }
  }

  /** A run that is still the person's (running or paused) counts what it queued. */
  private importCounts(): boolean {
    return this.importRun.state === 'running' || this.importRun.state === 'paused';
  }

  private async saveImport(): Promise<void> {
    await this.o.journal.updateAccountState(this.o.account, { import: { ...this.importRun } }).catch(() => undefined);
    this.changed();
  }

  private wakeImport(): void {
    if (this.importTimer) clearTimeout(this.importTimer);
    this.importTimer = null;
    for (const wake of this.importWaiters.splice(0)) wake();
  }

  private launchImport(): void {
    if (this.importWalker || this.importRun.state !== 'running' || !this.running) return;
    this.importWalker = this.importLoop()
      .catch(() => undefined)
      .finally(() => {
        this.importWalker = null;
        this.changed();
      });
  }

  /** Waits until the engine can take more and the queue is not already long. False: stop walking. */
  private async importReady(): Promise<boolean> {
    for (;;) {
      if (!this.running || this.importRun.state !== 'running') return false;
      if (this.pauseReason() === null && this.importBacklog() < this.o.pageSize) return true;
      await new Promise<void>((resolve) => this.importWaiters.push(resolve));
    }
  }

  /** Import items that are in flight or due now; ones waiting out a backoff do not hold the walk back. */
  private importBacklog(): number {
    const now = this.o.now();
    let count = 0;
    for (const record of this.records.values()) {
      if (record.source !== 'import' || record.state !== 'pending') continue;
      if (this.inflight.has(record.token) || (record.nextAttemptAt ?? 0) <= now) count++;
    }
    return count;
  }

  /** What the run queued that has not settled (saved, skipped or failed) yet, live work included. */
  private importPending(): number {
    let count = 0;
    for (const record of this.importRecords()) if (record.state === 'pending') count++;
    return count;
  }

  /** The run is done when the listing has been walked as often as it will be and nothing it brought in is still waiting. */
  private async finishImportIfDone(): Promise<void> {
    if (this.importRun.state !== 'running' || !this.importRun.walkDone || this.importPending() > 0) return;
    this.importRun = { ...this.importRun, state: 'done', finishedAt: this.o.now() };
    delete this.importRun.cursor;
    // "Your library is in your pod" says all that "your first picture is" would.
    this.tellFirstSaved();
    await this.saveImport();
    const { counts } = this.summary();
    this.notice({ kind: 'library-copied', saved: counts.saved, left: counts.failed + counts.skipped - (counts.projects ?? 0) - (counts.notMissed ?? 0) });
  }

  private notice(notice: MirrorNotice): void {
    try {
      this.o.onNotice?.(notice);
    } catch {
      // a notice that cannot be shown must not stop the copy
    }
  }

  /** Remembers, for good, that the first saved item is no longer news. False when it already was not. */
  private tellFirstSaved(): boolean {
    if (this.firstSavedTold) return false;
    this.firstSavedTold = true;
    void this.o.journal.updateAccountState(this.o.account, { firstSavedTold: true }).catch(() => undefined);
    return true;
  }

  private async importLoop(): Promise<void> {
    const { hosted, journal, account } = this.o;
    const running = () => this.running && this.importRun.state === 'running';
    if (this.importRun.walkDone) return this.finishImportIfDone();
    // One page back: deletions made while the run was down move older items up a page.
    let page = Math.max(0, (this.importRun.cursor?.page ?? 0) - 1);
    let passes = this.importRun.passes ?? 0;
    let failures = 0;
    let admitted = 0;
    const retryLater = async (): Promise<void> => {
      failures++;
      const delay = backoffDelay(failures, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
      await new Promise<void>((resolve) => {
        this.importTimer = setTimeout(resolve, delay);
        this.importWaiters.push(resolve);
      });
    };
    for (;;) {
      if (!(await this.importReady())) return;
      // Items newer than the connect baseline are the live walk's; they are never the import's.
      const baseline = await this.ensureBaseline();
      if (!baseline) {
        await retryLater();
        continue;
      }
      const listed = await hosted.listUserMediaFiles(page, this.o.pageSize, this.lifecycle?.signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
      if (!running()) return;
      if (!listed.ok) {
        await retryLater();
        continue;
      }
      failures = 0;
      const { items, totalPages } = listed.value;
      for (const [index, file] of items.entries()) {
        if (!running()) return;
        // Where the walk has been, by position, so going back a page to resume, or a short
        // catch-up pass, never lowers it; a paused, resumed or restarted run counts on.
        this.importRun.walked = Math.max(this.importRun.walked, page * this.o.pageSize + index + 1);
        if (this.records.has(file.token)) continue;
        if (this.loadRow(await journal.get(account, file.token))) continue;
        admitted++;
        const created = parseDate(file.created_at)?.getTime();
        const old = created === undefined || (baseline.kind === 'item' && created <= baseline.createdAt);
        let queued: boolean;
        if (!old) queued = await this.admit(file.token, file);
        else if (created === undefined) queued = await this.admit(file.token, undefined, 'bad-date', 'import');
        else queued = await this.admit(file.token, file, undefined, 'import');
        // The record is journalled already, so the next start skips it as known: the run counts it
        // and is saved now, not at the end of the page, so a quit or a pause landing during the
        // admission does not lose it from the run's totals (delta review 5). A cancelled run counts
        // nothing more.
        if (queued && this.importCounts()) {
          this.importRun = {
            ...this.importRun,
            ...(old ? {} : { live: [...(this.importRun.live ?? []), file.token] }),
            queued: (this.importRun.queued ?? 0) + 1,
          };
          await this.saveImport();
        }
        // A cancel that came in during the admission leaves nothing of this run behind.
        if (!running() && this.records.get(file.token)?.source === 'import' && !this.inflight.has(file.token)) await this.dropRecord(file.token);
      }
      page++;
      const endOfPass = items.length === 0 || (totalPages !== null && page >= totalPages);
      if (!endOfPass) {
        this.importRun.cursor = { page };
        await this.saveImport();
        continue;
      }
      // Deletions while the walk went on can slide items past it: go over the listing again,
      // and stop when a pass finds nothing new (at most `CATCH_UP_PASSES` more).
      passes++;
      if (passes > 1 && admitted === 0) passes = CATCH_UP_PASSES + 1;
      if (passes <= CATCH_UP_PASSES) {
        page = 0;
        admitted = 0;
        this.importRun = { ...this.importRun, cursor: { page: 0 }, passes };
        await this.saveImport();
        continue;
      }
      this.importRun = { ...this.importRun, walkDone: true, passes };
      delete this.importRun.cursor;
      await this.saveImport();
      return this.finishImportIfDone();
    }
  }

  /** The pod is full: the item waits (it is not the item's fault) and a running import pauses. */
  private async quotaHit(token: string, signal: AbortSignal): Promise<void> {
    if (this.importRun.state === 'running') {
      this.importRun = { ...this.importRun, state: 'paused', pausedBy: 'quota' };
      await this.saveImport();
      this.wakeImport();
    }
    return this.failTask(token, 'copy', 'store', signal, 'transient');
  }

  /** The pod refused this one item for its size. It is final for the item and affects nothing else. */
  private async refusedByPod(token: string): Promise<void> {
    await this.skip(token, 'too-large-for-pod');
  }

  /** A 413 or 507 that cannot be told apart: one item is skipped, a second different one means the pod is full. */
  private async refusedUnclear(token: string, signal: AbortSignal): Promise<void> {
    if (this.refusedItems.size > 0 && !this.refusedItems.has(token)) {
      this.refusedItems.clear();
      return this.quotaHit(token, signal);
    }
    this.refusedItems.add(token);
    await this.skip(token, 'too-large-for-pod');
  }

  // ---- delete pairing -------------------------------------------------------------------

  private async onHostedDeleted(token: string): Promise<void> {
    const record = this.records.get(token);
    if (!record) return;
    if (this.inflight.has(token)) {
      // Not aborted: a put cut off after the pod accepted it would leave a copy nothing points
      // at. It finishes, then the removal follows.
      this.deleted.add(token);
      return;
    }
    await this.beginRemoval(record);
  }

  /**
   * How many of these hosted items take a pod copy with them when the person deletes them in ArtCraft, by
   * the rules of `beginRemoval` and `removeCopy`: not a file the mirror did not write (the person's own
   * original), and not a copy that another item of this account still uses. For the question asked first.
   */
  copiesDeletedWith(tokens: readonly string[]): number {
    return this.copiesGoing(tokens).length;
  }

  /**
   * How many of `copiesDeletedWith` stay after all, because another account on this computer uses the
   * same copy: the question `removeCopy` asks the journal before it deletes.
   */
  async copiesKeptForOthers(tokens: readonly string[]): Promise<number> {
    const kept = await Promise.all(this.copiesGoing(tokens).map((url) => this.o.journal.isPairedElsewhere(url, this.o.account)));
    return kept.filter(Boolean).length;
  }

  /** The address of each item's copy that goes with it, as far as this account's records tell. */
  private copiesGoing(tokens: readonly string[]): string[] {
    const going = new Set(tokens);
    const urls: string[] = [];
    for (const token of going) {
      const record = this.records.get(token);
      const url = record && wroteCopy(record) ? copyToRemove(record) : undefined;
      if (!url) continue;
      const kept = [...(this.pairings.get(canonicalUrl(url)) ?? [])].some((other) => !going.has(other) && !LEAVING_POD.has(this.records.get(other)?.state ?? 'removing'));
      if (!kept) urls.push(url);
    }
    return urls;
  }

  private async beginRemoval(record: JournalRecord): Promise<void> {
    // An import twin points at the person's own pod item, which was never this mirror's to delete.
    if (record.twin) return this.dropTwin(record);
    // Neither was a file the mirror's put found already on the pod: it may be the person's own original,
    // imported on another computer (whose journal alone says so) or saved by another app. Only a copy
    // the mirror wrote itself is deleted; a leftover copy is better than a deleted original.
    if (!wroteCopy(record)) return this.dropRecord(record.token);
    const url = copyToRemove(record);
    if (url) {
      await this.patch(record.token, { state: 'removing', edit: undefined, descriptionUrl: url, lastDescriptionUrl: undefined, attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined });
      this.pump();
      return;
    }
    // Nothing reached the pod: the item has no copy to pair with.
    await this.dropRecord(record.token);
  }

  /** The hosted user and API origin that are signed in right now are the ones this mirror is for. */
  private sameIdentity(): boolean {
    return this.o.hosted.currentUsername() === this.hostedUser && this.o.hosted.currentHost() === this.hostedHost;
  }

  /**
   * Looks for saved items the hosted side no longer lists, in chunks. It never deletes: an item
   * whose own lookup says "not found" is only marked, and its pod copy stays until the person
   * asks for it to go (`removeGoneFromPod`). A different hosted user or API origin, an outage
   * or going offline stops the pass before anything is marked.
   *
   * It also asks the pod, for every saved item the hosted side still has, whether the pod copy is
   * still there. Only the pod's own "gone" answer (404 or 410 on the description) counts: a network
   * error, 401, 403, a 5xx or an unreadable description is "cannot tell" and changes nothing. A
   * copy that is gone (deleted from another device or by hand) is requeued for copying again; that
   * only ever writes, it never deletes. The multi-device limit is in the README.
   */
  private async verifyPass(force: boolean, minGapMs: number): Promise<VerifyResult> {
    const { journal, account } = this.o;
    const result: VerifyResult = { checked: 0, flagged: 0, requeued: 0, stoppedBy: 'done' };
    const state = await journal.getAccountState(account);
    // The hosted pass and the pod pass are recorded apart: one that could not run (the pod was
    // not open yet, the hosted side was down) never makes the other repeat.
    const due = (at: number | undefined) => force || at === undefined || this.o.now() - at >= minGapMs;
    const hostedDue = due(state?.verifiedAt);
    const podDue = due(state?.podVerifiedAt);
    if (!hostedDue && !podDue) return { ...result, stoppedBy: 'too-soon' };
    // A lookup made as a different hosted user, or on another backend, would call every item "gone".
    if (!this.sameIdentity()) return { ...result, stoppedBy: 'hosted-unavailable' };
    let stoppedBy: VerifyResult['stoppedBy'] = 'done';
    if (hostedDue) {
      const hostedStop = await this.hostedPass(result);
      if (hostedStop) stoppedBy = hostedStop;
      else await journal.updateAccountState(account, { verifiedAt: this.o.now() }).catch(() => undefined);
    }
    if (podDue && this.running) {
      const podStop = await this.podPass(result);
      if (podStop) stoppedBy = stoppedBy === 'done' ? podStop : stoppedBy;
      else await journal.updateAccountState(account, { podVerifiedAt: this.o.now() }).catch(() => undefined);
    }
    return { ...result, stoppedBy };
  }

  /** Marks saved items the hosted side no longer has. Returns why it stopped early, if it did. */
  private async hostedPass(result: VerifyResult): Promise<VerifyResult['stoppedBy'] | undefined> {
    const { hosted } = this.o;
    const signal = this.lifecycle?.signal;
    const saved = [...this.records.values()].filter((record) => record.state === 'saved').map((record) => record.token);
    for (let at = 0; at < saved.length; at += this.o.verifyChunk) {
      if (!this.canTalk()) return this.running ? 'hosted-unavailable' : 'not-running';
      const chunk = saved.slice(at, at + this.o.verifyChunk);
      const batch = await hosted.getMediaFiles(chunk, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
      if (!batch.ok || !this.sameIdentity()) return 'hosted-unavailable';
      const files = new Map(batch.value.map((file) => [file.token, file] as const));
      const present = new Set(files.keys());
      result.checked += chunk.length;
      for (const token of chunk) {
        if (present.has(token)) {
          await this.markPresent(token, files.get(token));
          continue;
        }
        // Absent from a batch is a hint. Only the item's own lookup answering "not found" counts.
        const own = await hosted.getMediaFile(token, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
        if (!own.ok && own.kind === 'unavailable') return 'hosted-unavailable';
        if (own.ok) {
          await this.markPresent(token, own.value);
          continue;
        }
        if (!this.canTalk()) return this.running ? 'hosted-unavailable' : 'not-running';
        if (!this.sameIdentity()) return 'hosted-unavailable';
        const record = this.records.get(token);
        if (record?.state !== 'saved') continue;
        if (!record.goneFromArtcraft) await this.patch(token, { goneFromArtcraft: true });
        result.flagged++;
      }
    }
    return undefined;
  }

  /**
   * Asks the pod about every saved item, and queues the ones whose copy it says is gone to be
   * copied again. Returns why it stopped early, if it did: such a pass is not recorded as done.
   *
   * A 404 is believed only with a second opinion and under a ceiling:
   * - the library container itself must answer, with this session, in the same pass (a pod, proxy
   *   or expired session that hides everything with 404 stops the pass as "cannot tell");
   * - if more than max(5, 10%) of the items checked are missing, nothing is requeued: the pass stops
   *   and raises `libraryMissing`, and only the person's "Copy again" goes on.
   * The pass keeps a cursor (the last token asked, and who was missing) in the journal, so one that
   * is interrupted (a stop, going offline, a restart) continues instead of starting again, and it
   * checks that it is still wanted between every two items.
   */
  private async podPass(result: VerifyResult): Promise<VerifyResult['stoppedBy'] | undefined> {
    const { journal, account } = this.o;
    const signal = this.lifecycle?.signal;
    const store = this.store;
    if (!store) return 'pod-unavailable';
    const state = await journal.getAccountState(account);
    if (state?.libraryMissing) return 'library-missing';
    const probe = await store.probeLibrary(signal).catch(() => 'unknown' as const);
    if (probe === 'unknown') return 'pod-unavailable';
    const saved = [...this.records.values()].filter((record) => record.state === 'saved').map((record) => record.token).sort();
    const resumed = state?.podCheck;
    const missing = new Set<string>(resumed?.missing ?? []);
    let checked = resumed?.checked ?? 0;
    const check: PodCheck = { halted: false, answers: new Map(), names: new Map() };
    const save = () => journal.updateAccountState(account, { podCheck: { after: last, checked, missing: [...missing] } }).catch(() => undefined);
    let last = resumed?.after ?? '';
    for (const token of saved) {
      if (token <= last) continue;
      if (!this.canTalk() || !this.sameIdentity()) {
        await save();
        return this.running ? 'pod-unavailable' : 'not-running';
      }
      const record = this.records.get(token);
      const url = record?.state === 'saved' ? record.descriptionUrl : undefined;
      if (url) {
        // A library the probe could not find makes every copy in it "missing" without a request each.
        const answer = probe === 'missing' ? 'missing' : await this.askPod(url, check, signal);
        if (!answer) {
          await save();
          return 'pod-unavailable';
        }
        if (record?.twin) {
          // The pod item a twin points at is the person's own: a missing one is only flagged.
          const gone = answer === 'missing';
          if (gone !== (record.twinOriginalMissing === true)) await this.patch(token, { twinOriginalMissing: gone ? true : undefined });
        } else if (answer === 'missing') missing.add(token);
        else {
          const podName = check.names.get(url);
          if (podName !== undefined) await this.resolveLegacyName(token, podName);
        }
      }
      checked++;
      last = token;
      if (missing.size > requeueCeiling(saved.length)) return this.raiseLibraryMissing(missing, checked);
      if (checked % POD_CHECK_SAVE_EVERY === 0) await save();
      if (this.o.podCheckPaceMs > 0) await this.sleep(this.o.podCheckPaceMs);
    }
    if (missing.size > requeueCeiling(checked)) return this.raiseLibraryMissing(missing, checked);
    for (const token of missing) if (await this.requeueMissing(token, signal)) result.requeued++;
    await journal.updateAccountState(account, { podCheck: undefined }).catch(() => undefined);
    return undefined;
  }

  /** Asks the pod once per copy. `undefined`: it could not tell and the pass should stop. */
  private async askPod(url: string, check: PodCheck, signal: AbortSignal | undefined): Promise<'present' | 'missing' | undefined> {
    const known = check.answers.get(url);
    if (known) return known;
    const store = this.store;
    if (!store || check.halted) return undefined;
    const got = await store.get(url, signal).catch(() => undefined);
    let answer: 'present' | 'missing' | undefined;
    if (got?.ok) {
      answer = 'present';
      check.names.set(url, got.value.value.asset.name ?? '');
    }
    // `not-found` with the reason `storage` is the pod's own 404 or 410. `out-of-scope` is the
    // store saying the address is not in its library, which is not the same as the copy being gone.
    else if (got && got.error.kind === 'not-found' && got.error.reason === 'storage') answer = 'missing';
    else if (got && (got.error.kind === 'failed' || got.error.kind === 'not-found')) return 'present'; // not gone as far as anyone can tell
    if (!answer) {
      // Offline or refused (the pod, the session): stop asking this pass rather than hammer it.
      check.halted = true;
      return undefined;
    }
    check.answers.set(url, answer);
    return answer;
  }

  private async raiseLibraryMissing(missing: Set<string>, checked: number): Promise<VerifyResult['stoppedBy']> {
    this.libraryMissing = { at: this.o.now(), checked, tokens: [...missing] };
    await this.o.journal.updateAccountState(this.o.account, { libraryMissing: this.libraryMissing, podCheck: undefined }).catch(() => undefined);
    this.changed();
    return 'library-missing';
  }

  /**
   * The person's "Copy again" after the pod check found a large share of the library missing:
   * queues those items to be copied again (the ones the hosted side still has), then lets the
   * pod check run again. Resolves with how many were queued.
   */
  async copyAgain(): Promise<number> {
    const info = this.libraryMissing;
    if (!this.running || !info || !this.sameIdentity()) return 0;
    let count = 0;
    for (const token of info.tokens) if (await this.requeueMissing(token, this.lifecycle?.signal)) count++;
    this.libraryMissing = null;
    await this.o.journal.updateAccountState(this.o.account, { libraryMissing: undefined, podCheck: undefined, podVerifiedAt: undefined }).catch(() => undefined);
    this.changed();
    return count;
  }

  /** Queues one saved item whose copy is gone to be copied again, if the hosted side still has it. */
  private async requeueMissing(token: string, signal: AbortSignal | undefined): Promise<boolean> {
    const url = this.records.get(token)?.descriptionUrl;
    if (!url || this.records.get(token)?.state !== 'saved') return false;
    // Another window may have carried out the person's delete: the journal says so, this window's memory does not.
    const row = await this.o.journal.get(this.o.account, token).catch(() => undefined);
    if (row?.lastError === 'removed-by-person') {
      await this.patch(token, REMOVED_BY_PERSON);
      return false;
    }
    // Only an item the hosted side still has is copied again; one it no longer lists is left to the hosted pass's mark.
    const own = await this.o.hosted.getMediaFile(token, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
    if (!own.ok || !this.sameIdentity()) return false;
    return withCopyLock(url, async () => {
      const current = this.records.get(token);
      if (current?.state !== 'saved' || current.descriptionUrl !== url) return false;
      await this.patch(token, {
        state: 'pending',
        // Not the import run's any more (cancelling or pausing it must not drop or hold this one),
        // and the old address is kept for a hosted delete that comes before the new copy.
        source: undefined,
        lastDescriptionUrl: url,
        descriptionUrl: undefined,
        sha256: undefined,
        // `createdCopyAt` stays: it names the old address, the one a delete before the new copy goes to.
        createdCopy: undefined,
        thumbnail: undefined,
        thumbnailTemplate: undefined,
        thumbnailAttempts: undefined,
        thumbnailNextAt: undefined,
        goneFromArtcraft: undefined,
        // The new copy is written from the hosted item as it is now, so nothing is owed to the old one.
        edit: undefined,
        writtenName: undefined,
        attempts: 0,
        repeats: undefined,
        nextAttemptAt: undefined,
        lastError: undefined,
      });
      this.pump();
      return true;
    });
  }

  /** A pause between two pod lookups that a stop ends at once. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.lifecycle?.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
    });
  }

  private async markPresent(token: string, file?: HostedMediaFile): Promise<void> {
    if (this.records.get(token)?.goneFromArtcraft) await this.patch(token, { goneFromArtcraft: undefined });
    if (file) await this.noteHostedName(token, file);
  }

  // ---- write-back of edits -----------------------------------------------------------------

  /**
   * Catch-up for an edit made while ArtCraft was closed or on another device: the hosted item is
   * already in hand (the verification pass reads it), so comparing its name with what the journal
   * last wrote costs no request, of the pod or anyone. A record that predates write-back has no
   * last-written name: the hosted name is kept aside and the pod check, which reads the description
   * anyway, compares it with the name the pod holds (`resolveLegacyName`).
   */
  private async noteHostedName(token: string, file: HostedMediaFile): Promise<void> {
    const record = this.records.get(token);
    // An import twin's pod item is the person's own original: a rename in ArtCraft is never written to it.
    if (record?.state !== 'saved' || record.twin || record.edit) return;
    const name = nameOf(file) ?? '';
    if (record.writtenName === undefined) {
      this.legacyNames.set(token, name);
      return;
    }
    if (record.writtenName === name) return;
    await this.patch(token, { edit: this.freshEdit(token) });
    this.pump();
  }

  /** A record from before write-back: the hosted name is the starting point; a pod name that differs is left alone. */
  private async resolveLegacyName(token: string, podName: string): Promise<void> {
    const record = this.records.get(token);
    const hostedName = this.legacyNames.get(token);
    if (record?.state !== 'saved' || record.writtenName !== undefined || record.edit || hostedName === undefined) return;
    this.legacyNames.delete(token);
    // When the two differ, a hosted rename from before the upgrade cannot be told from another app's
    // rename on the pod, and overwriting the person's pod data on a guess is the worse mistake: the
    // pod is left alone, and only a later hosted rename is written.
    await this.patch(token, { writtenName: hostedName });
  }

  /** The marker of a new announcement: one generation after the one it replaces. */
  private freshEdit(token: string): EditMarker {
    return { gen: (this.records.get(token)?.edit?.gen ?? 0) + 1, attempts: 0 };
  }

  /** The hosted side accepted a change to an item this mirror holds: owe its pod description an update. */
  private async markEdited(token: string): Promise<void> {
    const record = this.records.get(token);
    // Only an item this account's journal pairs, still wanted on the pod. A copy that has not begun
    // or is in flight may have read the title before the change: the marker waits for `saved`.
    // An import twin points at the person's own pod original, which ArtCraft leaves alone.
    if (!record || record.twin || (record.state !== 'saved' && record.state !== 'pending')) return;
    await this.patch(token, { edit: this.freshEdit(token) });
    this.pump();
  }

  /**
   * Brings one saved item's pod description up to date with the hosted title. The marker is removed
   * only when the pod confirmed the update or the stored description already says it, and only the
   * marker this attempt started from: an edit announced meanwhile leaves its own marker standing.
   * Never creates or deletes anything: a description the pod does not have ends the update (see
   * `description-gone`).
   */
  private async editCopy(token: string, signal: AbortSignal): Promise<void> {
    const store = this.store;
    const first = this.records.get(token);
    // A marker on an import twin (one made before the twin was recorded, or by an older build) is
    // dropped unwritten: the pod item it points at is the person's own original.
    if (first?.twin) {
      if (first.edit) await this.patch(token, { edit: undefined });
      return;
    }
    if (!store || first?.state !== 'saved' || !first.edit || first.edit.failed || !first.descriptionUrl) return;
    const url = first.descriptionUrl;
    // Not the signed-in hosted user and origin this journal was made for: write nothing, wait.
    if (!this.sameIdentity()) return this.deferEdit(token);
    const gen = first.edit.gen ?? 0;
    this.editGen.set(token, gen);
    try {
      await this.patch(token, { edit: { ...first.edit, nextAt: this.o.now() + this.retryDelay(first.edit.attempts + 1) } });
      const got = await this.o.hosted.getMediaFile(token, signal).catch(() => ({ ok: false as const, kind: 'unavailable' as const }));
      if (!got.ok) {
        // The hosted item is gone: nothing to write, and the delete pairing decides about the copy.
        if (got.kind === 'not-found') return this.finishEdit(token, gen, {});
        return this.failEdit(token, 'hosted-unavailable', signal, 'transient');
      }
      const name = nameOf(got.value) ?? '';
      // Nothing differs from what was last written: nothing to report, ask or write.
      if (this.records.get(token)?.writtenName === name) return this.finishEdit(token, gen, {});
      const { editDescription } = this.o;
      if (!editDescription) return this.failEdit(token, 'unsupported', signal, 'terminal');
      await withCopyLock(url, () => this.writeName(token, url, name, editDescription, store, signal, gen));
    } finally {
      this.editGen.delete(token);
    }
  }

  private async writeName(token: string, url: string, name: string, editDescription: EditDescription, store: PodStorePort, signal: AbortSignal, gen: number): Promise<void> {
    const record = this.records.get(token);
    if (signal.aborted || record?.state !== 'saved' || record.descriptionUrl !== url || !record.edit || record.edit.failed) return;
    let shared: boolean;
    try {
      shared = this.pairedHere(url, token) || (await this.o.journal.isPairedElsewhere(url, { ...this.o.account, token }));
    } catch {
      return this.failEdit(token, 'unexpected', signal, 'transient');
    }
    // Several hosted items saved the same bytes into one description: its title is not this item's alone.
    if (shared) return this.failEdit(token, 'shared-copy', signal, 'terminal');
    const outcome: NameEditOutcome = {};
    const done = await store.update(url, nameMutation(editDescription, name === '' ? null : name, outcome), { signal });
    if (!done.ok) return this.storeFailure(token, 'edit', done.error, signal);
    this.notePodUp();
    // All of these are final until the person retries: asking the same editor again answers the same.
    if (outcome.problem === 'refused') return this.failEdit(token, 'edit-refused', signal, 'terminal');
    if (outcome.problem === 'error') return this.failEdit(token, 'unexpected', signal, 'terminal');
    if (outcome.problem) return this.failEdit(token, 'invalid-description', signal, 'terminal');
    await this.finishEdit(token, gen, { writtenName: name });
  }

  /** Ends the update this attempt started, unless a newer edit has been announced since. */
  private async finishEdit(token: string, gen: number, extra: RecordPatch): Promise<void> {
    const current = this.records.get(token)?.edit;
    await this.patch(token, current && (current.gen ?? 0) === gen ? { ...extra, edit: undefined } : extra);
  }

  /** Not the right hosted account right now: nothing was learned or written, so wait, a little longer each time (counted apart from failed attempts, so waiting does not slow a later retry). */
  private async deferEdit(token: string): Promise<void> {
    const edit = this.records.get(token)?.edit;
    if (edit) await this.patch(token, { edit: { ...edit, defers: (edit.defers ?? 0) + 1, nextAt: this.o.now() + this.retryDelay((edit.defers ?? 0) + 1) } });
  }

  /** Counts a failed update. A transient one backs off for ever; a terminal one waits for the person's retry. */
  private async failEdit(token: string, reason: FailureReason, signal: AbortSignal, policy: Policy): Promise<void> {
    const edit = this.records.get(token)?.edit;
    if (!edit) return;
    // A newer edit was announced while this attempt ran: its marker is fresh and runs next.
    if ((edit.gen ?? 0) !== (this.editGen.get(token) ?? edit.gen ?? 0)) return;
    if (signal.aborted || (this.o.network && !this.o.network.isOnline()) || !this.o.session.isConnected()) return;
    const attempts = edit.attempts + 1;
    const repeats = (edit.last === reason ? edit.repeats ?? 0 : 0) + 1;
    const marker = { ...(edit.gen !== undefined ? { gen: edit.gen } : {}), attempts, last: reason, repeats };
    if (policy === 'terminal' || (typeof policy === 'number' && repeats >= policy)) {
      await this.patch(token, { edit: { ...marker, failed: reason } });
      return;
    }
    await this.patch(token, { edit: { ...marker, nextAt: this.o.now() + this.retryDelay(attempts, reason) } });
  }

  /**
   * The person's explicit choice: remove the pod copies of items ArtCraft no longer lists. The
   * only path that deletes on the strength of a lookup, and only after a confirmation in the UI.
   * Files the mirror did not write stay (`beginRemoval`); resolves with how many it does remove.
   */
  async removeGoneFromPod(): Promise<number> {
    if (!this.running || !this.sameIdentity()) return 0;
    let count = 0;
    for (const record of [...this.records.values()]) {
      if (record.state !== 'saved' || !record.goneFromArtcraft) continue;
      const removes = wroteCopy(record);
      await this.onHostedDeleted(record.token);
      if (removes) count++;
    }
    return count;
  }

  // ---- scheduling ---------------------------------------------------------------------

  private schedule(record: JournalRecord, restart = false): void {
    this.work.delete(record.token);
    const due = restart && (record.attempts < 3 || this.waitsForPod(record, this.o.now())) ? 0 : record.nextAttemptAt ?? 0;
    const priority = record.source === 'import' ? 1 : 0;
    if (record.state === 'pending') this.work.set(record.token, { kind: 'copy', due, seq: this.seq++, priority });
    else if (record.state === 'removing') this.work.set(record.token, { kind: 'remove', due, seq: this.seq++, priority: 0 });
    else if (record.state === 'saved' && record.edit && !record.edit.failed) {
      // An edit goes before a thumbnail backfill; the backfill is scheduled again when it is done.
      const at = restart && record.edit.attempts < 3 ? 0 : record.edit.nextAt ?? 0;
      // An edit that is backing off does not hold a thumbnail backfill that is due sooner.
      if (record.thumbnail === 'waiting' && (record.thumbnailNextAt ?? 0) < at) this.work.set(record.token, { kind: 'thumb', due: record.thumbnailNextAt ?? 0, seq: this.seq++, priority: record.thumbnailTemplate ? priority : 2 });
      else this.work.set(record.token, { kind: 'edit', due: at, seq: this.seq++, priority });
    } else if (record.state === 'saved' && record.thumbnail === 'waiting') this.work.set(record.token, { kind: 'thumb', due: record.thumbnailNextAt ?? 0, seq: this.seq++, priority: record.thumbnailTemplate ? priority : 2 });
  }

  private pauseReason(): PauseReason | null {
    return this.stopReason() ?? (this.podDown ? 'store-unavailable' : null);
  }

  private stopReason(): PauseReason | null {
    if (!this.running) return 'stopped';
    if (this.journalClosed) return 'journal-closed';
    if (!this.o.session.isConnected()) return 'session';
    if (this.o.network && !this.o.network.isOnline()) return 'offline';
    if (this.blocked) return this.blocked;
    if (!this.store || !this.exposureOk) return 'store-unavailable';
    return null;
  }

  private canTalk(): boolean {
    return this.running && this.o.session.isConnected() && (this.o.network?.isOnline() ?? true);
  }

  private pump(): void {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.pauseReason() !== null) return;
    const concurrency = this.podTrial ? 1 : this.o.concurrency;
    const now = this.o.now();
    const importHeld = this.importRun.state === 'paused';
    // A paused import's items wait, copies and thumbnails alike.
    const waiting = [...this.work.entries()].filter(([token, work]) => !this.inflight.has(token) && !(importHeld && work.priority > 0 && this.records.get(token)?.source === 'import')).sort((a, b) => a[1].priority - b[1].priority || a[1].due - b[1].due || a[1].seq - b[1].seq);
    let earliest = Number.POSITIVE_INFINITY;
    for (const [token, work] of waiting) {
      if (work.due > now) {
        earliest = Math.min(earliest, work.due);
        continue;
      }
      if (this.inflight.size >= concurrency) break;
      this.work.delete(token);
      this.launch(token, work.kind);
    }
    if (Number.isFinite(earliest)) this.pumpTimer = setTimeout(() => this.pump(), Math.max(0, earliest - now));
  }

  private launch(token: string, kind: WorkKind): void {
    const controller = new AbortController();
    this.lifecycle?.signal.addEventListener('abort', () => controller.abort(), { once: true });
    const done = (async () => {
      try {
        if (kind === 'copy') await this.copy(token, controller.signal);
        else if (kind === 'remove') await this.removeCopy(token, controller.signal);
        else if (kind === 'edit') await this.editCopy(token, controller.signal);
        else await this.backfillThumbnail(token, controller.signal);
      } catch {
        await this.failTask(token, kind, 'unexpected', controller.signal, 'transient').catch(() => undefined);
      } finally {
        this.inflight.delete(token);
        const record = this.records.get(token);
        if (record && this.running) {
          if (this.deleted.has(token)) {
            this.deleted.delete(token);
            await this.beginRemoval(record).catch(() => undefined);
          } else if (!this.work.has(token)) this.schedule(record);
        }
        this.pump();
        void this.finishImportIfDone().catch(() => undefined);
      }
    })();
    this.inflight.set(token, { controller, done });
  }

  // ---- the copy ------------------------------------------------------------------------

  private async copy(token: string, signal: AbortSignal): Promise<void> {
    const store = this.store;
    if (!store) return;
    // The attempt is counted, and the next one scheduled, before anything is downloaded, so
    // nothing that keeps failing can fetch the same file again without waiting its turn.
    const before = this.records.get(token);
    if (!before) return;
    if (this.heldByPause(token)) return;
    const attempt = before.attempts + 1;
    await this.patch(token, { attempts: attempt, nextAttemptAt: this.o.now() + this.retryDelay(attempt) });
    const hint = this.hints.get(token);
    this.hints.delete(token);
    // An item the person imported FROM their pod is already saved there: never copy it back.
    const early = await this.adoptTwin(token, signal, (imports) => imports.find((entry) => entry.token === token));
    if (early === 'retry') return this.failTask(token, 'copy', 'store', signal, 'transient');
    if (early === 'adopted') return;
    let file = hint;
    if (!file) {
      const got = await this.o.hosted.getMediaFile(token, signal);
      if (!got.ok) {
        if (got.kind === 'not-found') return this.skip(token, 'hosted-deleted');
        return this.failTask(token, 'copy', 'hosted-unavailable', signal, 'transient');
      }
      file = got.value;
    }
    const verdict = classify(file, { isIntermediate: this.o.isIntermediate });
    if (!verdict.copy) return this.skip(token, verdict.reason);

    let prompt: HostedPrompt | undefined;
    if (file.maybe_prompt_token) {
      const got = await this.o.hosted.getPrompt(file.maybe_prompt_token, signal);
      if (got.ok) prompt = got.value;
      else if (got.kind === 'unavailable') return this.failTask(token, 'copy', 'hosted-unavailable', signal, 'transient');
    }
    const referencedAssets: string[] = [];
    for (const reference of referenceTokens(prompt)) {
      const known = await this.o.journal.get(this.o.account, reference);
      if (known?.state === 'saved' && known.descriptionUrl) referencedAssets.push(`${known.descriptionUrl}#it`);
    }

    let bytes: Blob;
    try {
      bytes = await this.o.fetchPublicBytes(file.media_links.cdn_url, { maxBytes: this.o.maxBytes, signal });
    } catch (error) {
      const kind = error instanceof BytesError ? error.kind : 'unavailable';
      if (kind === 'too-large') return this.skip(token, 'too-large');
      if (kind === 'bad-url' || kind === 'gone') return this.failTask(token, 'copy', 'bytes-unavailable', signal, 'terminal');
      // A refused request cannot be told from a CORS block: after a few tries it is reported as one.
      // Never terminal for the item: whether the media host is reachable at all is judged once,
      // across every item (`mediaHostBlocked`), not by one item's failures.
      this.noteByteFailure(signal);
      if (kind === 'network') return this.failTask(token, 'copy', 'cdn-blocked', signal, 'transient');
      return this.failTask(token, 'copy', 'bytes-unavailable', signal, 'transient');
    }
    this.noteByteSuccess();
    // An import that died between the hosted upload and the token being recorded left only the bytes' hash.
    const late = await this.adoptTwin(token, signal, async (imports) => imports.find((entry) => entry.token === token) ?? (await this.matchByHash(imports, bytes, file)));
    if (late === 'retry') return this.failTask(token, 'copy', 'store', signal, 'transient');
    if (late === 'adopted') return;
    const sniffed = this.o.sniff(await blobHead(bytes), { extension: declaredExtension(file) });
    if (!sniffed) return this.skip(token, 'unsupported-type');
    const kind = kindOf(sniffed.contentType, sniffed.extension, verdict.expects);
    if (!kind || !agrees(verdict.expects, kind)) return this.skip(token, 'unsupported-type');

    const template = thumbnailTemplateOf(file, kind);
    let thumb: Thumbnail | undefined;
    if (kind !== 'model3d') thumb = await this.fetchThumbnail(template, signal);

    const description: AssetInput = {
      ...toAssetInput(file, prompt, { kind, referencedAssets }),
      ...(thumb ? { thumbnailEncodingFormat: thumb.contentType } : {}),
    };
    let saved = false;
    // The upload step (hash, then PUT) costs several times the file's size in the store, so it
    // is admitted by bytes in flight, not only by item count. The item holds its downloaded
    // `Blob` (one copy) while it waits.
    let release: () => void;
    try {
      release = await this.budget.acquire(bytes.size + (thumb?.bytes.size ?? 0), signal);
    } catch {
      return this.failTask(token, 'copy', 'unexpected', signal, 'transient'); // aborted: not counted
    }
    try {
      // A pause that came while this item waited for room stops it before anything is written.
      if (this.heldByPause(token)) return this.uncount(token, 'copy');
      for (let repeat = 0; ; repeat++) {
        // The twin may have been recorded while this item waited for its turn: look again before writing.
        const before = await this.adoptTwin(token, signal, (imports) => imports.find((entry) => entry.token === token));
        if (before === 'adopted') return;
        if (before === 'retry') return this.failTask(token, 'copy', 'store', signal, 'transient');
        const clock = removalClock;
        const put = await store.put({
          bytes,
          contentType: sniffed.contentType,
          extension: sniffed.extension,
          createdAt: parseDate(file.created_at) ?? new Date(this.o.now()),
          description,
          ...(thumb ? { thumbnail: { bytes: thumb.bytes } } : {}),
          signal,
        });
        if (!put.ok) return this.storeFailure(token, 'copy', put.error, signal);
        this.notePodUp();
        this.refusedItems.clear();
        // Under the copy's lock, so a delete deciding about the same pod copy sees this record or
        // runs wholly before it; one that took the copy while this put was writing it means
        // the put is repeated (it recreates the copy) rather than leaving a dead link.
        const url = canonicalUrl(put.value.descriptionUrl);
        let settled: 'saved' | 'twin' | 'twin-unsure' | 'repeat';
        this.unrecorded.set(url, (this.unrecorded.get(url) ?? 0) + 1);
        try {
          settled = await withCopyLock(url, async () => {
            if ((removedAt.get(url) ?? 0) > clock) return 'repeat';
            // A put that adopted a copy that was already there is the one a delete in another window
            // can overtake (this window's clock does not see it): ask the pod before calling it saved.
            if (put.value.existed) {
              const there = await store.get(url, signal);
              if (!there.ok) return 'repeat';
            }
            // The twin may have been recorded while the put was writing: the pod item the person imported
            // from is the pairing, and the copy this put just made (if it made one) is not wanted.
            const twin = await this.adoptTwin(token, signal, (imports) => imports.find((entry) => entry.token === token));
            if (twin === 'adopted') return 'twin';
            // The item IS a twin, but the pod could not say whether its original is there: nothing is
            // recorded over the twin, and the next attempt adopts it (or copies it, if the original is gone).
            if (twin === 'retry') return 'twin-unsure';
            await this.recordSaved(token, put.value, { kind, template, thumb, name: description.name ?? '' }, store, signal);
            return 'saved';
          });
        } catch (error) {
          if (!(error instanceof JournalWriteError)) throw error;
          // Not recorded, so not `saved`: the item stays pending and is copied (adopted) again.
          return this.failTask(token, 'copy', 'unexpected', signal, 'transient');
        } finally {
          const left = (this.unrecorded.get(url) ?? 1) - 1;
          if (left > 0) this.unrecorded.set(url, left);
          else this.unrecorded.delete(url);
        }
        if (settled === 'saved') {
          saved = true;
          break;
        }
        if (settled === 'twin' || settled === 'twin-unsure') {
          // A copy this put created is discarded through the removal path (pairing-checked, listed in the
          // journal until it is gone); one it found already there belongs to whoever made it.
          if (!put.value.existed) await this.discardCopy(url, signal);
          if (settled === 'twin-unsure') return this.failTask(token, 'copy', 'store', signal, 'transient');
          return;
        }
        if (repeat + 1 >= MAX_PUT_REPEATS) return this.failTask(token, 'copy', 'store', signal, 'transient');
      }
    } finally {
      release();
    }
    // The item is saved: from here on only its thumbnail is at stake.
    const record = this.records.get(token);
    if (saved && record?.source !== 'import' && this.tellFirstSaved()) this.notice({ kind: 'first-saved', what: kind });
    if (saved && record?.thumbnail === 'waiting' && !record.thumbnailTemplate) {
      await this.settleThumbnail(token, await this.thumbnailFrom(bytes, kind, signal), signal);
    }
  }

  /**
   * Adopts the item as the import twin of a pod item when the journal's import entries say it is:
   * by its token, or (for an intent whose upload had not reported its token) by the SHA-256 of the
   * bytes. The pod item must still exist: if the pod says it is gone the item is copied like any
   * other (and a stale entry for the token is dropped); if the pod cannot say, the copy waits.
   * Nothing is written to the pod.
   */
  private async adoptTwin(
    token: string,
    signal: AbortSignal,
    find: (imports: ImportTwin[]) => ImportTwin | undefined | Promise<ImportTwin | undefined>,
  ): Promise<'adopted' | 'none' | 'retry'> {
    let found: ImportTwin | undefined;
    try {
      found = await find(await this.o.journal.listImports(this.o.account));
    } catch {
      return 'none';
    }
    if (!found) return 'none';
    const store = this.store;
    if (!store) return 'retry';
    const there = await store.get(found.descriptionUrl, signal).catch(() => undefined);
    if (there && !there.ok && there.error.kind === 'not-found' && there.error.reason === 'storage') {
      if (found.token === token) await this.o.journal.removeImport(this.o.account, found.sha256).catch(() => undefined);
      return 'none';
    }
    // Offline, a server error or a conflict may pass: wait. An answer that asking again cannot change
    // (the pod refuses to show the original, it is outside the library, its description cannot be
    // read) adopts without the check: adopting writes nothing to the pod, and waiting would hold the
    // item for ever. The pod check flags the original later if it turns out to be gone.
    if (!there || (!there.ok && !unanswerable(there.error))) return 'retry';
    await this.patch(
      token,
      {
        state: 'saved',
        twin: true,
        twinOriginalMissing: undefined,
        descriptionUrl: found.descriptionUrl,
        sha256: found.sha256,
        createdCopyAt: undefined,
        createdCopy: undefined,
        thumbnail: 'none',
        thumbnailTemplate: undefined,
        // The pod original is never renamed from ArtCraft: an edit announced before the twin was known is dropped.
        edit: undefined,
        writtenName: undefined,
        lastError: undefined,
        attempts: 0,
        repeats: undefined,
        nextAttemptAt: undefined,
      },
      true,
    );
    if (found.token !== token) await this.o.journal.putImport({ ...found, state: 'done', token, updatedAt: this.o.now() });
    return 'adopted';
  }

  /**
   * An open intent whose bytes these are, and whose upload the hosted item can be: created no earlier
   * than the intent's first attempt began (less the clock skew), and no later than
   * `IMPORT_INTENT_MAX_AGE_MS` after its latest attempt. Both bounds are the item's own creation time,
   * not when the mirror looks: an upload whose answer was lost is adopted however long ArtCraft then
   * stays closed, and an older or much later independent item with equal bytes is not.
   */
  private async matchByHash(imports: ImportTwin[], bytes: Blob, file: HostedMediaFile): Promise<ImportTwin | undefined> {
    const created = parseDate(file.created_at)?.getTime();
    const open = imports.filter(
      (entry) =>
        entry.state === 'uploading' &&
        entry.token === undefined &&
        created !== undefined &&
        created >= entry.createdAt - IMPORT_CLOCK_SKEW_MS &&
        created <= entry.updatedAt + IMPORT_INTENT_MAX_AGE_MS,
    );
    if (open.length === 0) return undefined; // nothing in flight: no reason to hash
    const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer());
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return open.find((entry) => entry.sha256 === hex);
  }

  /**
   * A pod copy this mirror wrote that no record wants (see `AccountState.createdStrayCopies`): listed in the
   * journal first, so a failure or a restart cannot lose it, then removed if nothing pairs with it.
   */
  private async discardCopy(url: string, signal: AbortSignal): Promise<void> {
    await noteStrayCopy(this.o.journal, this.o.account, url).catch(() => {
      this.journalFailing = true;
      this.changed();
    });
    await this.removeStray(url, signal);
  }

  /** Tries every listed stray copy again; called once the store is open (start, reconnect). */
  private async removeStrays(signal: AbortSignal): Promise<void> {
    const listed = (await this.o.journal.getAccountState(this.o.account).catch(() => undefined))?.createdStrayCopies ?? [];
    for (const url of listed) {
      if (signal.aborted || !this.running) return;
      await this.removeStray(url, signal);
    }
  }

  /**
   * Removes one stray copy under the copy's lock, unless a record of any account pairs with it or a
   * put of the same bytes is in flight (the copy is then someone's, and stays listed until it is not).
   * Only a removal the pod confirmed, or the pod's own "not there", takes it off the list.
   */
  private async removeStray(url: string, signal: AbortSignal): Promise<void> {
    const store = this.store;
    if (!store || signal.aborted) return;
    const key = canonicalUrl(url);
    await withCopyLock(key, async () => {
      if (this.journalFailing || this.journalClosed || this.unrecorded.has(key)) return;
      let paired: boolean;
      try {
        paired = this.pairedHere(key, '') || (await this.o.journal.isPairedElsewhere(key));
      } catch {
        return;
      }
      if (paired) return;
      let removed: Result<void>;
      try {
        removed = await store.remove(key, signal);
      } catch {
        return;
      } finally {
        noteRemoved(key);
      }
      if (!removed.ok && !(removed.error.kind === 'not-found' && removed.error.reason === 'storage')) return;
      await forgetStrayCopy(this.o.journal, this.o.account, key).catch(() => undefined);
    });
  }

  /**
   * The hosted twin is gone: its record goes, and so does the import entry for its bytes if that entry
   * is this twin's (another twin of the same bytes may own it now). The pod item stays.
   */
  private async dropTwin(record: JournalRecord): Promise<void> {
    if (record.sha256) {
      const entry = await this.o.journal.getImport(this.o.account, record.sha256);
      if (entry?.token === record.token) await this.o.journal.removeImport(this.o.account, record.sha256);
    }
    await this.dropRecord(record.token);
  }

  private async recordSaved(
    token: string,
    value: PutOutcome,
    context: { kind: AssetKind; template: string | null | undefined; thumb: Thumbnail | undefined; name: string },
    store: PodStorePort,
    signal: AbortSignal,
  ): Promise<void> {
    const { kind, thumb, name } = context;
    const template = thumbnailUrl(context.template) ? context.template : undefined;
    const awaited = kind !== 'model3d' && (template !== undefined || (this.o.makeThumbnail !== undefined && hasPicture(kind)));
    let thumbnail: 'attached' | 'waiting' | 'none' = awaited ? 'waiting' : 'none';
    if (value.thumbnailUrl !== undefined) thumbnail = 'attached';
    else if (thumb && value.thumbnailMissing) {
      const attached = await this.attachThumb(store, value.descriptionUrl, thumb, signal);
      if (attached.ok) thumbnail = 'attached';
      else if (attached.refused) thumbnail = 'none';
    }
    // A copy found already there is still the mirror's when another item's record says it wrote it.
    const own = !value.existed || (await this.o.journal.isMirrorsOwn(value.descriptionUrl, { ...this.o.account, token }).catch(() => false));
    // A delete of this copy that was interrupted earlier was withdrawn by the store's put; if it
    // could not be (a journal that was down), the veto of the next `resumePending` stops it.
    await this.patch(
      token,
      {
      state: 'saved',
      twin: undefined,
      twinOriginalMissing: undefined,
      descriptionUrl: value.descriptionUrl,
      lastDescriptionUrl: undefined,
      sha256: value.sha256,
      // Where this put wrote the copy, if it did; one it found already there may be the person's own
      // (review R1). The address, not a flag, so a later move of the row by any build cannot carry it (F2).
      createdCopyAt: own ? canonicalUrl(value.descriptionUrl) : undefined,
      createdCopy: undefined,
      thumbnail,
      thumbnailTemplate: thumbnail === 'waiting' ? template ?? undefined : undefined,
      thumbnailAttempts: 0,
      thumbnailNone: undefined,
      thumbnailNextAt: thumbnail === 'waiting' ? this.o.now() + (this.o.thumbnailDelaysMs[0] ?? 0) : undefined,
      // What this copy was written with; an `edit` marker made while it was in flight is kept.
      writtenName: name,
      lastError: undefined,
      attempts: 0,
      repeats: undefined,
      nextAttemptAt: undefined,
      },
      true,
    );
  }

  /** A paused import starts no copy: this item waits, `pending`, until the run resumes. */
  private heldByPause(token: string): boolean {
    return this.importRun.state === 'paused' && this.records.get(token)?.source === 'import';
  }

  private async fetchThumbnail(template: string | null | undefined, signal: AbortSignal): Promise<Thumbnail | undefined> {
    const url = thumbnailUrl(template);
    if (!url) return undefined;
    try {
      const bytes = await this.o.fetchPublicBytes(url, { maxBytes: this.o.maxThumbnailBytes, signal });
      const sniffed = this.o.sniff(await blobHead(bytes));
      return sniffed?.contentType.startsWith('image/') ? { bytes, contentType: sniffed.contentType } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Links a thumbnail to a saved description with the preserving editor. `refused`: the description
   * cannot be edited (or no editor exists), which is final: the item stays saved with no thumbnail
   * and nothing is tried again. The editor is asked first, on the description as stored, so a
   * refused description never gets a thumbnail uploaded that nothing could link or delete. With no
   * editor nothing is uploaded either.
   */
  private async attachThumb(
    store: PodStorePort,
    descriptionUrl: string,
    thumb: Thumbnail,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; refused: boolean; error: MediaStoreError }> {
    const { editDescription } = this.o;
    if (!editDescription) return { ok: false, refused: true, error: { kind: 'unsupported', reason: 'no-validator' } };
    const outcome: ThumbnailEditOutcome = {};
    // Ask the editor about the description as it is now, before anything is uploaded: a thumbnail the
    // edit would then refuse to link would be left on the pod unlinked, and nothing would ever delete it.
    const checked = await store.update(descriptionUrl, thumbnailDryRun(editDescription, outcome), { signal });
    if (outcome.problem) return { ok: false, refused: true, error: { kind: 'unsupported', reason: 'description-invalid' } };
    if (!checked.ok) return { ok: false, refused: false, error: checked.error };
    const attached = await store.attachThumbnail(descriptionUrl, { bytes: thumb.bytes, mutate: thumbnailMutation(editDescription, thumb.contentType, outcome), signal });
    return attached.ok ? { ok: true } : { ok: false, refused: outcome.problem !== undefined, error: attached.error };
  }

  /**
   * A thumbnail that was not there when the item was copied. The hosted one is asked for on the
   * retry schedule; when there is none, or the schedule has run out, one is made from the item's
   * own bytes, downloaded again (the same schedule covers a download that fails).
   */
  private async backfillThumbnail(token: string, signal: AbortSignal): Promise<void> {
    const record = this.records.get(token);
    if (!record?.descriptionUrl || record.thumbnail !== 'waiting') return;
    if (!record.thumbnailTemplate) return this.settleThumbnail(token, await this.missingThumbnail(token, signal), signal);
    const thumb = await this.fetchThumbnail(record.thumbnailTemplate, signal);
    const last = this.o.thumbnailDelaysMs[(record.thumbnailAttempts ?? 0) + 1] === undefined;
    if (!thumb && last && this.o.makeThumbnail && !signal.aborted) {
      return this.patch(token, { thumbnailTemplate: undefined, thumbnailAttempts: 0, thumbnailNextAt: undefined });
    }
    return this.settleThumbnail(token, thumb ?? 'later', signal);
  }

  /** Attaches a thumbnail, records that there is none to have, or schedules the next try. */
  private async settleThumbnail(token: string, thumb: Thumbnail | 'none' | 'later', signal: AbortSignal): Promise<void> {
    const store = this.store;
    const record = this.records.get(token);
    if (!store || !record?.descriptionUrl || record.thumbnail !== 'waiting' || signal.aborted) return;
    const settle = (thumbnail: 'attached' | 'none') =>
      this.patch(token, {
        thumbnail,
        thumbnailTemplate: undefined,
        thumbnailNextAt: undefined,
        ...(thumbnail === 'none' && this.o.makeThumbnail ? { thumbnailNone: true as const } : {}),
      });
    if (thumb === 'none') return settle('none');
    if (thumb !== 'later') {
      const attached = await this.attachThumb(store, record.descriptionUrl, thumb, signal);
      if (attached.ok) return settle('attached');
      if (attached.refused || attached.error.kind === 'not-found') return settle('none');
      if (attached.error.kind === 'exposed') return this.storeFailure(token, 'thumb', attached.error, signal);
    }
    if (signal.aborted) return;
    const attempts = (record.thumbnailAttempts ?? 0) + 1;
    const delay = this.o.thumbnailDelaysMs[attempts];
    if (delay === undefined) return settle('none');
    await this.patch(token, { thumbnailAttempts: attempts, thumbnailNextAt: this.o.now() + delay });
  }

  /** The thumbnail of a saved item whose bytes are no longer at hand, for the last resort: the item's own picture. */
  private async missingThumbnail(token: string, signal: AbortSignal): Promise<Thumbnail | 'none' | 'later'> {
    const got = await this.o.hosted.getMediaFile(token, signal);
    if (!got.ok) return got.kind === 'not-found' ? 'none' : 'later';
    const file = got.value;
    const verdict = classify(file, { isIntermediate: this.o.isIntermediate });
    if (!verdict.copy || verdict.expects === 'model' || verdict.expects === 'audio') return 'none';
    // An item from before thumbnails were retried may have a hosted one by now: far less to download.
    const hosted = await this.fetchThumbnail(thumbnailTemplateOf(file, verdict.expects === 'video' ? 'video' : 'image'), signal);
    if (hosted) return hosted;
    let bytes: Blob;
    try {
      bytes = await this.o.fetchPublicBytes(file.media_links.cdn_url, { maxBytes: this.o.maxBytes, signal });
    } catch (error) {
      return error instanceof BytesError && ['too-large', 'bad-url', 'gone'].includes(error.kind) ? 'none' : 'later';
    }
    const sniffed = this.o.sniff(await blobHead(bytes), { extension: declaredExtension(file) });
    const kind = sniffed && kindOf(sniffed.contentType, sniffed.extension, verdict.expects);
    return kind ? this.thumbnailFrom(bytes, kind, signal) : 'none';
  }

  /** Makes a thumbnail from an item's bytes. `none`: this webview cannot show them, so asking again would not help. `later`: it took too long. */
  private async thumbnailFrom(bytes: Blob, kind: AssetKind, signal: AbortSignal): Promise<Thumbnail | 'none' | 'later'> {
    if (!this.o.makeThumbnail || !hasPicture(kind)) return 'none';
    const made = await this.o.makeThumbnail(bytes, kind, signal).catch(() => undefined);
    if (made === 'slow') return 'later';
    if (!made || made.size > this.o.maxThumbnailBytes) return 'none';
    const sniffed = this.o.sniff(await blobHead(made));
    return sniffed?.contentType.startsWith('image/') ? { bytes: made, contentType: sniffed.contentType } : 'none';
  }

  // ---- removal -------------------------------------------------------------------------

  private async removeCopy(token: string, signal: AbortSignal): Promise<void> {
    const store = this.store;
    const first = this.records.get(token);
    if (!store || !first) return;
    const url = first.descriptionUrl;
    if (!url) return this.dropRecord(token);
    // The pod copy is named by content hash, so other records (another hosted account on this pod,
    // or this account holding the same bytes twice) may share it. Decide and delete under the
    // copy's lock, so a concurrent copy or delete of the same bytes cannot interleave.
    let repair: string[] = [];
    await withCopyLock(url, async () => {
      const record = this.records.get(token);
      if (!record || record.descriptionUrl !== url || record.state !== 'removing') return;
      if (signal.aborted) return;
      // Queued by an older build, which did not ask whose file it is (see `beginRemoval`).
      if (!wroteCopy(record)) return this.dropRecord(token);
      // A journal that cannot be written cannot be trusted to say what pairs with a copy.
      if (this.journalFailing) return this.failTask(token, 'remove', 'unexpected', signal, 'transient');
      let shared: boolean;
      try {
        shared = this.pairedHere(url, token) || (await this.o.journal.isPairedElsewhere(url, { ...this.o.account, token }));
      } catch {
        // The journal cannot say who else pairs with this copy: weak evidence never deletes.
        return this.failTask(token, 'remove', 'unexpected', signal, 'transient');
      }
      // Another record still pairs with it: only this token's pairing goes, and a delete the
      // store has pending for the copy is withdrawn so a later start cannot finish it.
      if (shared) {
        const withdrawn = await store.withdrawPending(url, signal).catch(() => undefined);
        // `incomplete`: an earlier delete already took the description, so the records that still
        // pair with the copy point at nothing. They are copied again once this lock is released.
        if (withdrawn?.ok && withdrawn.value === 'incomplete') repair = this.pairedTokens(url, token);
        return this.dropRecord(token);
      }
      let removed: Result<void>;
      try {
        removed = await store.remove(url, signal);
      } finally {
        // Whatever it answered, a delete that started may have taken the description, and a put
        // that adopted the copy meanwhile must be repeated, not recorded on a dead link.
        noteRemoved(url);
      }
      // Only the pod's own "not there" (reason `storage`) says the copy is gone. `out-of-scope` and
      // `no-library` are also `not-found`, and say nothing about the copy: it is kept, and tried again.
      if (removed.ok || (removed.error.kind === 'not-found' && removed.error.reason === 'storage')) {
        this.notePodUp();
        return this.dropRecord(token);
      }
      return this.storeFailure(token, 'remove', removed.error, signal);
    });
    for (const other of repair) await this.requeueMissing(other, signal);
  }

  /**
   * The person's own delete of one pod item, from "My pod" (never called without their confirmation).
   * The hosted item, if there is one, stays, so its records are first marked `removed-by-person`: from
   * then on no walk, event or pod check copies it again or reports it missing, whatever happens to the
   * delete. The file goes through the store's journalled delete, so a cut connection is completed later.
   * The same rules as `removeCopy`: under the copy's lock, never on a journal that cannot be trusted,
   * and never while a record of another account still uses the copy.
   */
  async deleteFromPod(descriptionUrl: string, { onlyCopies = false }: { onlyCopies?: boolean } = {}): Promise<PodDeleteResult> {
    const url = canonicalUrl(descriptionUrl);
    return withCopyLock(url, async () => {
      const store = this.store;
      const { journal, account } = this.o;
      if (!store || !this.canTalk() || this.journalFailing || this.journalClosed) return 'failed';
      const mine = (await journal.list(account).catch(() => undefined))?.filter((record) => (record.descriptionUrl ?? record.lastDescriptionUrl) === url);
      if (!mine) return 'failed';
      if (this.unrecorded.has(url) || mine.some((record) => this.inflight.has(record.token))) return 'busy';
      // The desktop gallery only removes files this account's own put created.
      // Check under the lock, before changing even the local records. A twin,
      // equal bytes found on the pod, or a missing journal is not evidence.
      if (onlyCopies && !mine.some((record) => wroteCopy(record) && copyToRemove(record) === url)) return 'unverified';
      // A row on its way out finds the file gone and finishes by itself.
      const marked = mine.filter((record) => record.state !== 'removing' && record.state !== 'remove-failed');
      const write = async (record: JournalRecord, patch: RecordPatch) => {
        // A row another window or the relay wrote is not in memory here: only the journal is changed.
        if (this.records.has(record.token)) await this.patch(record.token, patch, true);
        else await journal.update(account, record.token, patch, this.o.now());
      };
      const restore = async () => {
        for (const record of marked) {
          const before = Object.fromEntries(Object.keys(REMOVED_BY_PERSON).map((key) => [key, record[key as keyof JournalRecord]])) as RecordPatch;
          await write(record, before).catch(() => undefined);
        }
        this.pump();
      };
      try {
        for (const record of marked) await write(record, REMOVED_BY_PERSON);
        if (await journal.isPairedElsewhere(url)) {
          await restore();
          return 'shared';
        }
      } catch {
        await restore();
        return 'failed';
      }
      const removed = await store.remove(url, this.lifecycle?.signal).catch(() => undefined);
      noteRemoved(url);
      if (removed?.ok || (removed?.error.kind === 'not-found' && removed.error.reason === 'storage')) return 'deleted';
      // Did the delete take hold? `none` and `withdrawn` say the item is still there and nothing is pending.
      const left = await store.withdrawPending(url).catch(() => undefined);
      if (left?.ok && left.value !== 'incomplete') {
        await restore();
        return 'failed';
      }
      this.resumed = false;
      this.retryPrepareLater();
      return 'finishing';
    });
  }

  /** The records of this account, other than `except`, that are saved on the copy. */
  private pairedTokens(url: string, except: string): string[] {
    return [...(this.pairings.get(canonicalUrl(url)) ?? [])].filter((other) => other !== except && this.records.get(other)?.state === 'saved');
  }

  /** Another record of this account, other than `except`, pairs with the copy and is not itself leaving. */
  private pairedHere(url: string, except: string): boolean {
    for (const other of this.pairings.get(canonicalUrl(url)) ?? []) {
      const state = this.records.get(other)?.state;
      if (other !== except && state !== undefined && state !== 'removing' && state !== 'remove-failed') return true;
    }
    return false;
  }

  private async dropRecord(token: string): Promise<void> {
    await this.o.journal.remove(this.o.account, token);
    const record = this.records.get(token);
    const shared = record?.descriptionUrl ? [...(this.pairings.get(canonicalUrl(record.descriptionUrl)) ?? [])].filter((other) => other !== token) : [];
    if (record) this.unindex(record);
    this.records.delete(token);
    this.states.delete(token);
    this.work.delete(token);
    this.hints.delete(token);
    this.changed();
    // A title that was left alone because another item shared the copy is owed again once it no longer does.
    for (const other of shared) {
      if (this.records.get(other)?.edit?.failed === 'shared-copy') await this.patch(other, { edit: this.freshEdit(other) });
    }
    if (shared.length > 0) this.pump();
  }

  private index(record: JournalRecord): void {
    if (!record.descriptionUrl) return;
    const key = canonicalUrl(record.descriptionUrl);
    const tokens = this.pairings.get(key) ?? new Set<string>();
    tokens.add(record.token);
    this.pairings.set(key, tokens);
  }

  private unindex(record: JournalRecord): void {
    if (!record.descriptionUrl) return;
    const key = canonicalUrl(record.descriptionUrl);
    const tokens = this.pairings.get(key);
    tokens?.delete(record.token);
    if (tokens?.size === 0) this.pairings.delete(key);
  }

  // ---- failures ------------------------------------------------------------------------

  private async skip(token: string, reason: SkipReason): Promise<void> {
    await this.patch(token, { state: 'skipped', lastError: reason, nextAttemptAt: undefined, skippedOver: reason === 'too-large' ? this.o.maxBytes : undefined, skippedFormats: reason === 'unsupported-type' ? FORMATS : undefined });
  }

  private async retryOne(token: string): Promise<boolean> {
    const record = this.records.get(token);
    if (!record) return false;
    if (record.state === 'failed') await this.patch(token, { state: 'pending', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined });
    else if (record.state === 'skipped' && record.lastError === 'bad-date') await this.patch(token, { state: 'pending', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined });
    else if (record.state === 'remove-failed') await this.patch(token, { state: 'removing', attempts: 0, repeats: undefined, nextAttemptAt: undefined, lastError: undefined });
    else if (record.state === 'pending' || record.state === 'removing') await this.patch(token, { nextAttemptAt: undefined });
    else if (record.state === 'saved' && record.edit && !UPDATE_LEFT_ALONE.has(record.edit.failed ?? 'unexpected')) await this.patch(token, { edit: this.freshEdit(token) });
    else if (record.state === 'saved' && record.thumbnail === 'waiting') await this.patch(token, { thumbnailNextAt: undefined, thumbnailAttempts: 0 });
    else return false;
    return true;
  }

  private recheck(): void {
    // A store opened while the pod refused the person found its storage without them: open it again.
    if (this.blocked === 'storage-refused') this.store = null;
    this.blocked = null;
    this.exposureOk = false;
    // One more try without an answer is enough to say again that the pod does not answer.
    const missed = this.podMisses > 0;
    this.endPodDown();
    if (missed) this.podMisses = 1;
    // The person asked for it now: what only waits because the pod failed does not wait any longer.
    const now = this.o.now();
    for (const [token, work] of this.work) {
      const record = this.records.get(token);
      if (work.due > now && POD_FAILURES.has((work.kind === 'edit' ? record?.edit?.last : record?.lastError) ?? '')) work.due = now;
    }
    this.changed();
    void this.prepare();
  }

  private notePodMiss(kind: 'silent' | 'failing'): void {
    this.podMisses++;
    this.podMissKind = kind;
  }

  /**
   * The pod could not be reached or answered with a server error. Every try costs a download from
   * ArtCraft, so once several items in a row have met it the whole queue waits, asks the pod itself
   * further and further apart, and then sends one item at a time until one gets through.
   */
  private notePodDown(token: string): void {
    this.podFailed.add(token);
    if (this.podFailed.size < POD_DOWN_ITEMS) return;
    this.podTrial = true;
    this.waitForPod();
  }

  private waitForPod(): void {
    if (this.podDownTimer) return;
    this.podDown = true;
    this.podDownWaits++;
    this.podDownTimer = setTimeout(() => {
      this.podDownTimer = null;
      void this.askWhetherPodIsBack();
    }, backoffDelay(this.podDownWaits, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random));
    this.changed();
  }

  private async askWhetherPodIsBack(): Promise<void> {
    const round = this.podDownRound;
    const store = this.store;
    // Without a store `prepare` is already asking, and the queue waits for it.
    const answer = store && this.canTalk() ? await store.probeLibrary(this.lifecycle?.signal).catch(() => 'unknown' as const) : 'ok';
    // (A timer: an upload that began before the pause has failed meanwhile, and the wait is on again.)
    if (round !== this.podDownRound || !this.running || !this.podDown || this.podDownTimer) return;
    if (answer === 'unknown') {
      this.podWasGone = true;
      this.podMisses++;
      // One folder that never lists is not a pod that takes nothing: at the slowest pace an item goes too.
      if (this.o.baseDelayMs * 2 ** (this.podDownWaits - 1) < this.o.maxDelayMs) return this.waitForPod();
      this.podDown = false;
      this.wakePodWaiters();
      this.changed();
      return this.pump();
    }
    this.podDown = false;
    // It answers again; whether it also takes files shows with the next item.
    if (this.podMissKind === 'silent') this.podMisses = 0;
    // It really was away: what waited for it alone is due. (When it answers reads and refuses only
    // these items, they keep their own pace.) `now`, not 0, so items never tried yet go first.
    if (this.podWasGone) this.wakePodWaiters();
    this.podWasGone = false;
    this.changed();
    this.pump();
  }

  /** The pod took something: the queue goes on as usual, and items that waited for the pod alone do not wait any longer. */
  private notePodUp(): void {
    const wasTrial = this.podTrial;
    this.endPodDown();
    this.wakePodWaiters();
    if (wasTrial) {
      this.changed();
      this.pump();
    }
  }

  private wakePodWaiters(): void {
    const now = this.o.now();
    for (const record of this.records.values()) {
      if (this.inflight.has(record.token) || !this.waitsForPod(record, now)) continue;
      const work = this.work.get(record.token);
      if (work && work.due > now) work.due = now;
    }
  }

  private endPodDown(): void {
    this.podDownRound++;
    this.podFailed.clear();
    this.podDown = this.podTrial = this.podWasGone = false;
    this.podDownWaits = 0;
    this.podMisses = 0;
    if (this.podDownTimer) clearTimeout(this.podDownTimer);
    this.podDownTimer = null;
  }

  /** Backing off for the pod's failure, and not tried for the usual longest wait (one that always fails keeps that pace). */
  private waitsForPod(record: JournalRecord, now: number): boolean {
    return (record.state === 'pending' || record.state === 'removing') && POD_FAILURES.has(record.lastError ?? '') && now - record.updatedAt >= this.o.maxDelayMs;
  }

  private async storeFailure(token: string, kind: WorkKind, error: MediaStoreError, signal: AbortSignal): Promise<void> {
    const down = error.reason === 'storage' && (error.kind === 'offline' || error.kind === 'failed');
    if (down && !signal.aborted && this.canTalk()) {
      this.notePodDown(token);
      // One server error can be the item's; no answer at all is the pod's.
      if (error.kind === 'offline') this.notePodMiss('silent');
      else if (this.podDown) this.notePodMiss('failing');
    } else if (error.kind === 'forbidden' || error.kind === 'too-large') this.podMisses = 0;
    if (error.kind === 'exposed') {
      this.blocked = error.reason === 'library-exposed' ? 'exposed' : 'exposure-unknown';
      this.target = this.store?.exposureTarget() ?? this.target;
      this.exposureOk = false;
      this.changed();
      // Not the item's fault and not counted against it: the pause holds the queue until the person acts.
      return this.uncount(token, kind);
    }
    if (kind === 'copy') {
      const refusal = podRefusal(error);
      if (refusal === 'no-space') return this.quotaHit(token, signal);
      if (refusal === 'item') return this.refusedByPod(token);
      if (refusal === 'unclear') return this.refusedUnclear(token, signal);
      if (error.kind === 'too-large') return this.skip(token, 'too-large');
    }
    // A repeated failure of the same deterministic kind is final until the person retries.
    // A pod's own 404 on an update is not believed on its own (as in the pod check): retried a few
    // times, then reported. Nothing is recreated or deleted here; only the pod check, with its
    // second opinion, ever requeues a copy.
    const { reason, policy } =
      kind === 'edit' && error.kind === 'not-found' && error.reason === 'storage'
        ? { reason: 'description-gone' as const, policy: DETERMINISTIC_REPEATS }
        : this.classifyStoreError(error);
    // A 401 and a 403 both read as "forbidden". While the session refreshes the first is
    // transient, so the store is opened again with the fresh fetch before giving up.
    if (reason === 'forbidden' && !signal.aborted) {
      this.store = null;
      this.exposureOk = false;
      void this.prepare();
    }
    return this.failTask(token, kind, reason, signal, policy);
  }

  private classifyStoreError(error: MediaStoreError): { reason: FailureReason; policy: Policy } {
    switch (error.kind) {
      case 'conflict':
        // `reentrant`: the copy was busy answering a veto. Not the item's fault; try again.
        if (error.reason === 'reentrant') return { reason: 'store', policy: 'transient' };
        return { reason: 'conflict', policy: DETERMINISTIC_REPEATS };
      case 'forbidden':
        return { reason: 'forbidden', policy: this.o.blockedAttempts };
      case 'unsupported':
        return { reason: 'unsupported', policy: DETERMINISTIC_REPEATS };
      case 'too-large':
        return { reason: 'invalid-description', policy: 'terminal' };
      case 'offline':
        return { reason: 'offline', policy: 'transient' };
      case 'not-found':
        return { reason: 'store', policy: 'transient' };
      default:
        if (DETERMINISTIC_REASONS.has(error.reason)) return { reason: 'invalid-description', policy: DETERMINISTIC_REPEATS };
        return { reason: error.reason === 'unexpected' ? 'unexpected' : 'store', policy: 'transient' };
    }
  }

  /**
   * Records a failed attempt. A transient failure (outage, timeout, server error, expired
   * session) never ends an item: it backs off, up to a ceiling, and goes on. A terminal one, or
   * one that kept repeating past its own limit, becomes `failed` and waits for the person.
   */
  private async failTask(token: string, kind: WorkKind, reason: FailureReason, signal: AbortSignal, policy: Policy): Promise<void> {
    const record = this.records.get(token);
    if (!record) return;
    // Stopped, disconnected or deleted: nothing was learned, so the attempt does not count.
    if (kind === 'edit') return this.failEdit(token, reason, signal, policy);
    if (signal.aborted || (this.o.network && !this.o.network.isOnline()) || !this.o.session.isConnected()) return this.uncount(token, kind);
    if (kind === 'thumb') return; // a thumbnail miss never fails the saved item
    // A copy was counted when it began; the other kinds are counted here.
    const attempts = kind === 'copy' ? record.attempts : record.attempts + 1;
    const repeats = (record.lastError === reason ? record.repeats ?? 0 : 0) + 1;
    const removing = kind === 'remove';
    if (policy === 'terminal' || (typeof policy === 'number' && repeats >= policy)) {
      await this.patch(token, { state: removing ? 'remove-failed' : 'failed', attempts, repeats, lastError: reason, nextAttemptAt: undefined });
      return;
    }
    await this.patch(token, { attempts, repeats, lastError: reason, nextAttemptAt: this.o.now() + this.retryDelay(attempts, reason) });
  }

  private async uncount(token: string, kind: WorkKind): Promise<void> {
    const record = this.records.get(token);
    if (kind !== 'copy' || !record || record.state !== 'pending') return;
    await this.patch(token, { attempts: Math.max(0, record.attempts - 1), nextAttemptAt: undefined });
  }

  /** Backoff, capped at a quarter of an hour; an item that has failed many times waits a day. */
  private retryDelay(attempts: number, reason?: FailureReason): number {
    // An outage can be long and is waited out at the usual pace; an item that keeps failing for
    // some other reason is not worth a download every quarter of an hour. (Tries while the pod is
    // away say nothing about the item.)
    if (attempts > LONG_WAIT_AFTER && !this.podWasGone && (reason === 'store' || reason === 'unexpected' || reason === 'invalid-description')) return LONG_WAIT_MS;
    return backoffDelay(attempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
  }

  private noteByteFailure(signal: AbortSignal): void {
    if (signal.aborted) return;
    this.byteFailures++;
    this.changed();
  }

  private noteByteSuccess(): void {
    const first = !this.bytesEverOk;
    this.byteFailures = 0;
    this.bytesEverOk = true;
    if (first) void this.o.journal.updateAccountState(this.o.account, { bytesEverOk: true }).catch(() => undefined);
    this.changed();
  }

  // ---- store and session -----------------------------------------------------------------

  private prepare(): Promise<void> {
    const startedAt = this.generation;
    this.preparing ??= this.prepareOnce().finally(() => {
      this.preparing = null;
      this.changed();
      this.pump();
      // The session or network changed while this ran, and its own `prepare()` joined this one: no
      // run is left for that change, so one starts now.
      if (this.running && this.generation !== startedAt && !this.store && this.o.session.isConnected() && (this.o.network?.isOnline() ?? true)) void this.prepare();
      // The store is open: the pod pass that could not run at start (or after a reconnect) can.
      if (this.running && this.store && this.exposureOk) void this.verify(false, this.o.verifyOnStartAfterMs).catch(() => undefined);
    });
    return this.preparing;
  }

  private async prepareOnce(): Promise<void> {
    if (!this.running || !this.o.session.isConnected() || !(this.o.network?.isOnline() ?? true)) return;
    const signal = this.lifecycle?.signal;
    if (!signal) return;
    const generation = this.generation;
    if (!this.store) {
      const opened = await this.o.openStore(signal, { allowUnknownExposureFor: (url) => this.isConfirmed(url) }).catch(() => ({ ok: false as const, reason: 'failed' as const }));
      // A session change while this was opening: the store it built used the previous fetch.
      if (generation !== this.generation || !this.running) return;
      if (!opened.ok) {
        if (opened.reason !== 'refused') return this.podNotReady(opened.reason);
        // Retrying cannot help until the profile or the pod changes: pause until the person checks again.
        this.blocked = 'storage-refused';
        return;
      }
      this.store = opened.store;
      this.storeAttempts = 0;
    }
    if (!this.exposureOk && this.blocked === null) {
      const ensured = await this.store.ensureLibrary(signal).catch(() => undefined);
      if (generation !== this.generation || !this.store) return;
      this.target = this.store.exposureTarget();
      if (!ensured || !ensured.ok) return this.podNotReady(ensured && !ensured.ok && ensured.error.kind === 'offline' ? 'offline' : 'failed');
      this.podMisses = 0;
      const report = ensured.value;
      this.libraryUrl = report.url;
      this.target = report.url ?? report.probed;
      if (report.url === null) {
        // No library, and the storage root is exposed or could not be checked: nothing was created
        // and the root is never offered for confirmation. When the pod refused the store's requests,
        // the root was not read as the person, and the pause says that instead.
        this.blocked = this.store.refusedSignIn?.() === true ? 'storage-refused' : 'storage-unsafe';
      } else if (report.exposure === 'private') this.exposureOk = true;
      else if (report.exposure === 'exposed') this.blocked = 'exposed';
      else if (this.isConfirmed(report.url)) this.exposureOk = true;
      else this.blocked = 'exposure-unknown';
    }
    if (this.exposureOk && !this.resumed) {
      this.resumed = true;
      await this.resumeDeletes(this.store, signal);
      await this.removeStrays(signal);
    }
  }

  /**
   * Finishes the deletes the store journalled earlier, except for a copy a record still pairs
   * with. The store asks just before each destructive request. The answer comes from this
   * account's records and the journal (never from the store: a call into it for that copy fails
   * `reentrant` while the question is open): `"withdraw"` if any record of any hosted account
   * pairs with the copy, `false` if the journal cannot say. A copy whose description is already
   * gone but that a record pairs with is copied again, for the hosted item that still exists.
   */
  private async resumeDeletes(store: PodStorePort, signal: AbortSignal): Promise<void> {
    const damaged = new Set<string>();
    const shouldResume = async (entry: PendingDelete): Promise<boolean | 'withdraw'> => {
      try {
        // Records that cannot be trusted to be complete (the journal cannot be written or has closed)
        // decide nothing: the delete stays journalled.
        if (this.journalFailing || this.journalClosed) return false;
        const url = canonicalUrl(entry.descriptionUrl);
        if (this.unrecorded.has(url)) return false;
        // A delete an older build began for a file the mirror did not write (see `beginRemoval`).
        if ([...this.records.values()].some((record) => LEAVING_POD.has(record.state) && record.descriptionUrl === url && !wroteCopy(record))) return 'withdraw';
        const paired = this.pairedHere(url, '') || (await this.o.journal.isPairedElsewhere(url));
        if (!paired) return true;
        if (entry.phase === 'deleted') {
          // The description is already gone: the entry stays until the records that pair with the
          // copy have been queued to be copied again (the put that does it withdraws the entry).
          damaged.add(url);
          return false;
        }
        return 'withdraw';
      } catch {
        return false;
      }
    };
    const resumed = await store.resumePending({ signal, shouldResume }).catch(() => undefined);
    if (resumed?.ok) for (const done of resumed.value.entries) if (done.outcome === 'completed') noteRemoved(done.descriptionUrl);
    let incomplete = !resumed?.ok;
    for (const url of damaged) {
      for (const token of this.pairedTokens(url, '')) if (!(await this.requeueMissing(token, signal))) incomplete = true;
    }
    // The resume or a repair could not finish (offline, hosted lookup unavailable, stopped): the
    // entries are still journalled, so a later prepare asks again.
    if (incomplete && !signal.aborted) {
      this.resumed = false;
      this.retryPrepareLater();
    }
  }

  /** Bumped whenever the session or network changes what an in-flight store open would mean. */
  private generation = 0;

  private isConfirmed(target: string): boolean {
    for (const url of this.confirmed) {
      if (target === url || target.startsWith(url.endsWith('/') ? url : `${url}/`)) return true;
    }
    return false;
  }

  /** The pod was asked for its library and did not answer, or not with something useful. */
  private podNotReady(reason: 'offline' | 'failed'): void {
    if (this.canTalk()) this.notePodMiss(reason === 'offline' ? 'silent' : 'failing');
    this.retryPrepareLater();
  }

  private retryPrepareLater(): void {
    this.storeAttempts++;
    if (!this.running) return;
    const delay = backoffDelay(this.storeAttempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
    if (this.prepareTimer) clearTimeout(this.prepareTimer);
    this.prepareTimer = setTimeout(() => {
      this.prepareTimer = null;
      void this.prepare();
    }, delay);
  }

  private onSessionChange(): void {
    if (!this.running) return;
    this.generation++;
    this.endPodDown();
    if (this.o.session.isConnected()) {
      this.store = null;
      this.exposureOk = false;
      this.blocked = null;
      this.resumed = false;
      void this.prepare().then(() => this.reconcile().catch(() => undefined));
    } else {
      for (const { controller } of this.inflight.values()) controller.abort();
      this.store = null;
      this.exposureOk = false;
    }
    this.changed();
  }

  /** The journal connection is gone: nothing can be recorded, so nothing is copied or removed until a reload. */
  private onJournalClosed(): void {
    if (!this.running) return;
    this.journalClosed = true;
    for (const { controller } of this.inflight.values()) controller.abort();
    this.changed();
  }

  private onNetworkChange(): void {
    if (!this.running) return;
    this.endPodDown();
    if (this.o.network?.isOnline()) {
      void this.prepare().then(() => this.reconcile().catch(() => undefined));
    } else {
      for (const { controller } of this.inflight.values()) controller.abort();
    }
    this.changed();
  }

  // ---- journal and notifications ---------------------------------------------------------------

  /**
   * Updates memory, then the journal. A journal write that fails is not hidden: the mirror says
   * so (`journalUnavailable`), and a `strict` patch (the one that records `saved`) is undone and
   * throws, so an item is never `saved` in memory only, where another account's delete cannot
   * see it.
   */
  private async patch(token: string, raw: RecordPatch, strict = false): Promise<void> {
    // Addresses are kept in the store's canonical form, here and in the journal.
    const patch: RecordPatch = { ...raw };
    if (typeof patch.descriptionUrl === 'string') patch.descriptionUrl = canonicalUrl(patch.descriptionUrl);
    if (typeof patch.lastDescriptionUrl === 'string') patch.lastDescriptionUrl = canonicalUrl(patch.lastDescriptionUrl);
    const now = this.o.now();
    const current = this.records.get(token);
    if (!current) return;
    const next: JournalRecord = { ...current, ...patch, updatedAt: now };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
    this.unindex(current);
    this.records.set(token, next);
    this.index(next);
    this.states.set(token, stateFromRecord(next));
    this.work.delete(token);
    this.schedule(next);
    this.changed();
    if (next.state === 'saved' && current.state !== 'saved' && next.descriptionUrl) {
      for (const listener of [...this.savedListeners]) {
        try {
          listener(next.descriptionUrl);
        } catch {
          // a faulty subscriber must not stop the mirror
        }
      }
    }
    try {
      await this.o.journal.update(this.o.account, token, patch, now);
      if (this.journalFailing) {
        this.journalFailing = false;
        this.changed();
      }
    } catch {
      if (!this.journalFailing) {
        this.journalFailing = true;
        this.changed();
      }
      if (strict && this.records.get(token) === next) {
        this.unindex(next);
        this.records.set(token, current);
        this.index(current);
        this.states.set(token, stateFromRecord(current));
        this.work.delete(token);
        this.schedule(current);
        this.changed();
        throw new JournalWriteError();
      }
    }
  }

  private changed(): void {
    this.version++;
    for (const wake of this.importWaiters.splice(0)) wake();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // a faulty subscriber must not stop the mirror
      }
    }
  }
}

/** What `deleteFromPod` makes of a record: nothing left to copy, check, rename or remove for it. A twin stays a twin. */
const REMOVED_BY_PERSON: RecordPatch = {
  state: 'skipped',
  lastError: 'removed-by-person',
  descriptionUrl: undefined,
  lastDescriptionUrl: undefined,
  createdCopyAt: undefined,
  createdCopy: undefined,
  thumbnail: undefined,
  thumbnailTemplate: undefined,
  thumbnailAttempts: undefined,
  thumbnailNextAt: undefined,
  twinOriginalMissing: undefined,
  goneFromArtcraft: undefined,
  edit: undefined,
  attempts: 0,
  repeats: undefined,
  nextAttemptAt: undefined,
};

/** A journal write that had to succeed did not. */
class JournalWriteError extends Error {}

/** A store answer about a description that asking again will not change. */
function unanswerable(error: MediaStoreError): boolean {
  if (error.kind === 'forbidden') return true;
  if (error.kind === 'not-found') return error.reason !== 'storage';
  return DETERMINISTIC_REASONS.has(error.reason);
}

function stateFromRecord(record: JournalRecord): ItemState {
  switch (record.state) {
    case 'saved':
      return {
        kind: 'saved',
        descriptionUrl: record.descriptionUrl ?? '',
        thumbnail: record.thumbnail ?? 'none',
        ...(record.edit && !record.edit.failed ? { update: 'updating' as const } : {}),
        ...(record.edit?.failed ? { updateFailed: record.edit.failed } : {}),
        ...(record.twin && record.twinOriginalMissing ? { originalMissing: true as const } : {}),
      };
    case 'failed':
      return { kind: 'failed', reason: (record.lastError as FailureReason) ?? 'unexpected', attempts: record.attempts };
    case 'skipped':
      return { kind: 'skipped', reason: (record.lastError as SkipReason) ?? 'unsupported-type' };
    case 'removing':
      return { kind: 'removing', attempts: record.attempts };
    case 'remove-failed':
      return { kind: 'remove-failed', reason: (record.lastError as FailureReason) ?? 'unexpected', attempts: record.attempts };
    default:
      return { kind: 'pending', attempts: record.attempts, ...(record.lastError ? { lastError: record.lastError as FailureReason } : {}) };
  }
}

/** What the store's sniffer reports for 3D formats without a registered type: a generic one, told apart by its extension. */
const GENERIC_3D_EXTENSIONS = new Set(['.ply', '.spz', '.fbx', '.pmx', '.pmd']);

/** Raise this when the store learns to recognise more file types, so items skipped before are tried once more. */
const FORMATS = 1;

function kindOf(contentType: string, extension: string, expects: Expected): AssetKind | undefined {
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('audio/')) return 'audio';
  // MP4 and WebM hold sound on its own too, and their first bytes do not say which: the record does.
  if (contentType.startsWith('video/')) return expects === 'audio' ? 'audio' : 'video';
  if (contentType.startsWith('model/')) return 'model3d';
  if (contentType === 'application/octet-stream' && GENERIC_3D_EXTENSIONS.has(extension)) return 'model3d';
  return undefined;
}

const hasPicture = (kind: AssetKind): kind is ThumbnailSource => kind === 'image' || kind === 'video';

/**
 * The extension the hosted record declares, which the sniffer needs only for formats with no
 * signature (SPZ, OBJ, text FBX). It narrows and never decides: the bytes still have to be one.
 */
function declaredExtension(file: HostedMediaFile): string | undefined {
  const type = file.media_type.toLowerCase();
  if (type === 'spz' || type === 'obj' || type === 'fbx') return `.${type}`;
  const name = file.maybe_original_filename?.toLowerCase();
  const dot = name?.lastIndexOf('.') ?? -1;
  return name && dot >= 0 ? name.slice(dot) : undefined;
}

/** A 3D record whose bytes are an image is a cover screenshot, not the model. */
function agrees(expects: Expected, kind: AssetKind): boolean {
  return expects !== 'model' || kind === 'model3d';
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The pod copy a record is removed with, or undefined when nothing of it reached the pod. */
function copyToRemove(record: JournalRecord): string | undefined {
  if (record.state !== 'saved' && record.state !== 'removing' && record.state !== 'remove-failed' && record.state !== 'pending') return undefined;
  // A record the pod check queued to be copied again has no address of its own yet; the one it had is used.
  return record.descriptionUrl ?? (record.state === 'pending' ? record.lastDescriptionUrl : undefined);
}

/** Whether the mirror itself wrote the file this record points at (or no file is known): only then is it the mirror's to delete. */
function wroteCopy(record: JournalRecord): boolean {
  const address = record.descriptionUrl ?? record.lastDescriptionUrl;
  return !address || (!record.twin && record.createdCopyAt === canonicalUrl(address));
}
