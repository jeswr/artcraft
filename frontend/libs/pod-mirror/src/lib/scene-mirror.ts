// AUTHORED-BY Claude Opus 5.6
import type { MediaStoreError } from '@jeswr/pod-media-store';
import type { ProjectDocument, ProjectDocumentStore, ProjectListItem, ProjectSummary, ProjectVersion } from '@jeswr/pod-media-store/documents';
import { jsonHash } from './board-content.js';
import { type OpenDocumentsResult, isOutage, sameProjectVersion, withCopyLock } from './board-mirror.js';
import { podTime } from './board-restore.js';
import { BytesError } from './bytes.js';
import { backoffDelay, podRefusal } from './mirror.js';
import { buildPodScene, isUntouchedScene, readPodScene, SCENE_POD_FORMAT, sceneCopyId, sceneCopyName, sceneHash, sceneName, sceneParts } from './scene-content.js';
import type { ScenePut } from './scene-documents.js';
import type { SceneRecord, SceneRecords } from './scene-records.js';
import type { ImportState, ItemState, NetworkPort, PauseReason, SessionPort } from './types.js';

/**
 * Copies the 3D Stage scenes of one ArtCraft account to the pod, one project document each. The
 * hosted library is the source of truth: a save is handed over once ArtCraft has accepted it, and
 * the hosted lists are looked through for scenes that changed elsewhere, or while nothing ran.
 *
 * - Automatically update only the exact pod version this computer wrote. Otherwise ask first.
 *   Keep both creates a separate scene and leaves the changed one intact.
 * - Nothing here deletes from the pod.
 * - Scenes older than the connection wait for "Copy my library" (the asset mirror's import).
 */

/** A scene as the hosted lists name it. */
export interface HostedScene {
  token: string;
  title: string | null;
  /** Changes whenever the scene is saved or renamed. */
  revision: string;
  /** The public address of the scene file. */
  url: string;
  createdAt?: Date;
}

export interface SavedScene {
  token: string;
  title: string;
  json: string;
}

export type SceneCopyFailure =
  | 'conflict'
  | 'too-large'
  | 'unreadable-scene'
  /** ArtCraft lists the scene, but its file is not there (or not yet): each check of the library asks once more. */
  | 'missing-file'
  /** The scene file could not be downloaded in several tries; each check of the library tries once more. */
  | 'file-unreachable'
  | 'unreadable-copy'
  | 'copy-changed'
  | 'removed'
  | 'both-unverified'
  | 'forbidden'
  | 'pod-full'
  /** The pod refused this one scene for its size. */
  | 'too-large-for-pod'
  | 'store';

export interface SceneProblem {
  token: string;
  name: string;
  reason: SceneCopyFailure;
  /** A separate copy or a scene renamed on the pod may have a different title. */
  podName?: string;
  hostedSavedAt?: number;
  podSavedAt?: number;
  /** The document at the scene's address is not itself a scene. */
  cannotReplace?: true;
}

export interface SceneMirrorSummary {
  version: number;
  paused: PauseReason | null;
  /** The pause is this copier's own privacy check, which `retry` asks again. */
  recheckable: boolean;
  /** Scenes whose copy is on the pod as they are now, as far as this computer knows. */
  saved: number;
  waiting: number;
  listingIncomplete?: boolean;
  checkingName?: string;
  /** Scenes older than the connection, which only "Copy my library" copies. */
  older: number;
  /** The same problem object until a new version needs a new decision. */
  problems: SceneProblem[];
}

export interface SceneMirrorOptions {
  records: SceneRecords;
  /** `complete` is false when a part of the hosted library could not be listed. */
  listScenes(signal: AbortSignal): Promise<{ scenes: readonly HostedScene[]; complete: boolean }>;
  /** Reads a scene file, without credentials. Rejects with a `BytesError`. */
  fetchScene(url: string, maxBytes: number, signal: AbortSignal): Promise<string>;
  openDocuments(signal: AbortSignal): Promise<OpenDocumentsResult>;
  /** The asset mirror: its pause holds here too, and its import decides about older scenes. */
  assets: { stateOf(token: string): ItemState | undefined; paused(): PauseReason | null; importState(): ImportState; subscribe(listener: () => void): () => void };
  session: SessionPort;
  /**
   * The ArtCraft account of this copier is still the one signed in. Asked around every list and before every
   * write: the hosted project list is of whoever is signed in, and must not reach another person's pod.
   */
  sameAccount?(): boolean;
  network?: NetworkPort;
  /** How a scene the person just saved ended up. */
  onSaved?(outcome: { name: string; problem: SceneCopyFailure | null; keptBoth?: true; keptPod?: true }, token: string): void;
  listIntervalMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  recoverAfterMs?: number;
  now?: () => number;
  random?: () => number;
}

interface Pair {
  key: string;
  podSavedAt?: number;
  version: ProjectVersion;
  /** The hosted title and scene the person was shown. */
  hash: string;
}

interface Job {
  token: string;
  title: string | null;
  /** Only a live save or an explicit answer needs a notice. */
  live: boolean;
  /** Held until the person asks to copy the older library. */
  older: boolean;
  revision?: string;
  attempts: number;
  listingIncomplete?: boolean;
  refusals?: number;
  dueAt: number;
  choice?: Pair & { action: Exclude<SceneRetryAction, 'retry'> };
}

interface Source {
  kind: 'source';
  scene: Record<string, unknown>;
  hash: string;
  createdAt?: Date;
}

interface Store {
  docs: ProjectDocumentStore;
  root: string;
  checkedKeys?: ReadonlySet<string>;
}

/** The store's own limit for a document. */
const MAX_SCENE_BYTES = 2 * 1024 * 1024;
/** Only a complete library check can resume verification of a completed write. */
const NEXT_CHECK = Infinity;

const DEFAULTS = { listIntervalMs: 10 * 60_000, baseDelayMs: 5000, maxDelayMs: 5 * 60_000, maxAttempts: 6, recoverAfterMs: 20_000 };

type Outcome =
  | { kind: 'done'; name: string; keptBoth?: true }
  | { kind: 'kept' | 'missing' | 'removed' | 'stopped' | 'waiting' }
  | { kind: 'later'; dueAt?: number }
  | { kind: 'problem'; reason: SceneCopyFailure; pair?: Pair; podName?: string; cannotReplace?: true };

export type SceneRetryAction = 'retry' | 'replace' | 'leave' | 'both';

export class SceneMirror {
  private readonly o: typeof DEFAULTS & { now: () => number; random: () => number } & SceneMirrorOptions;
  private readonly jobs = new Map<string, Job>();
  private readonly problems = new Map<string, { job: Job; detail: SceneProblem; pair?: Pair }>();
  /** Persisted records are evidence of earlier writes, never proof of present copies. */
  private readonly verified = new Set<string>();
  private readonly writtenHere = new Set<string>();
  private records = new Map<string, SceneRecord>();
  private listed = false;
  private listingIncomplete = false;
  private recording = Promise.resolve();
  /** What the last complete listing named; null before there was one. */
  private named: ReadonlySet<string> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribers: (() => void)[] = [];
  private lifecycle: AbortController | null = null;
  private store: Store | null = null;
  private blocked: 'exposed' | 'exposure-unknown' | null = null;
  private blockedChecks = 0;
  private storeAttempts = 0;
  private storeDueAt = 0;
  private working: Promise<void> | null = null;
  private walking: Promise<void> | null = null;
  /** A pending library check must not undo a more recent save or decision. */
  private savedMeanwhile = new Set<string>();
  private wake: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private lastPause: PauseReason | null = null;
  private lastImport: ImportState = 'idle';
  private version = 0;
  private cached: SceneMirrorSummary | null = null;

  constructor(options: SceneMirrorOptions) {
    this.o = { ...DEFAULTS, now: () => Date.now(), random: Math.random, ...options };
  }

  /** Rejects when the local record cannot be read: then nothing is copied. */
  async start(): Promise<void> {
    if (this.lifecycle) return;
    const { listed, scenes } = await this.o.records.load();
    this.listed = listed;
    this.records = scenes;
    this.verified.clear();
    this.writtenHere.clear();
    this.lifecycle = new AbortController();
    this.lastPause = this.o.assets.paused();
    this.lastImport = this.o.assets.importState();
    this.unsubscribers.push(
      this.o.assets.subscribe(() => this.onAssetsChanged()),
      this.o.session.subscribe(() => this.onConnectionChanged()),
      ...(this.o.network ? [this.o.network.subscribe(() => this.onConnectionChanged())] : []),
    );
    this.interval = setInterval(() => void this.checkLibrary(), this.o.listIntervalMs);
    this.changed();
    void this.checkLibrary();
  }

  async stop(): Promise<void> {
    this.lifecycle?.abort();
    this.lifecycle = null;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    if (this.interval) clearInterval(this.interval);
    if (this.wake) clearTimeout(this.wake);
    this.interval = this.wake = null;
    await this.idle();
    this.changed();
  }

  /** ArtCraft accepted this save. Only queues: the caller never waits and never sees an error. */
  sceneSaved({ token, title }: SavedScene): void {
    if (!this.lifecycle || token === '' || !this.sameAccount()) return;
    this.savedMeanwhile.add(token);
    if (!this.listed) {
      // Without an observed revision this scene cannot predate connection.
      // Record that fact even while the copier is paused or closing.
      this.recording = this.recording.then(async () => withCopyLock(await sceneCopyId(token), async () => {
        const prior = await this.recordFor(token);
        if (!prior || (prior.state === 'left' && !prior.kept && !prior.problem)) await this.remember(token, { state: 'left' });
      })).catch(() => undefined);
    }
    // A queued save is a wake-up, never a second source of scene bytes.
    this.enqueue({ token, title, choice: this.jobs.get(token)?.choice, live: true, older: false, attempts: 0, dueAt: 0 });
    this.pump();
  }

  /**
   * The person's retry. For a conflict only `replace` permits overwriting, and only the copy they were
   * asked about. `leave` keeps that copy, `both` adds the ArtCraft version beside it.
   */
  retry(token: string, action: SceneRetryAction = 'retry'): void {
    const problem = this.problems.get(token);
    this.liftBlock();
    if (problem) {
      const { job, pair, detail } = problem;
      if (action !== 'retry' && (!pair || (action !== 'both' && detail.cannotReplace))) return;
      this.savedMeanwhile.add(token);
      const choice = action !== 'retry' && pair ? { ...pair, action } : undefined;
      this.enqueue({ ...job, choice, live: true, older: false, attempts: 0, refusals: 0, dueAt: 0 });
    }
    this.pump();
  }

  /** Asks the pod again whether the library is private, after this copier paused for it. */
  recheck(): void {
    this.liftBlock();
    this.changed();
    this.pump();
  }

  summary(): SceneMirrorSummary {
    if (this.cached?.version === this.version) return this.cached;
    const paused = this.pauseReason();
    let older = 0;
    for (const [token, record] of this.records) {
      if (record.problem || this.problems.has(token) || this.jobs.has(token)) continue;
      // A scene deleted in ArtCraft is no longer one that "Copy my library" could add.
      if (record.state === 'left' && record.revision !== undefined && !record.kept && (this.named?.has(token) ?? true)) older++;
    }
    const checking = [...this.jobs.values()].filter((job) => job.listingIncomplete);
    this.cached = {
      version: this.version,
      paused,
      recheckable: paused !== null && paused === this.blocked,
      saved: this.verified.size,
      listingIncomplete: this.listingIncomplete || checking.length > 0,
      checkingName: checking.length === 1 ? sceneName(checking[0].title) : undefined,
      waiting: [...this.jobs.values()].filter((job) => !this.held(job)).length,
      older,
      problems: [...this.problems.values()].map(({ detail }) => detail),
    };
    return this.cached;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stops, and forgets which scenes were copied. Nothing on the pod changes. */
  async forget(): Promise<void> {
    await this.stop();
    await this.o.records.clear();
  }

  /** Resolves when nothing is being listed or written. */
  async idle(): Promise<void> {
    while (this.walking || this.working) await (this.walking ?? this.working);
    await this.recording;
  }

  // ---- finding scenes -----------------------------------------------------------------------

  /** Looks through the hosted lists for scenes the pod does not have as they are now. */
  checkLibrary(): Promise<void> {
    this.walking ??= this.walk()
      .catch(() => undefined) // the next check tries again
      .finally(() => {
        this.walking = null;
        this.changed();
        this.pump();
      });
    return this.walking;
  }

  private async walk(): Promise<void> {
    const signal = this.lifecycle?.signal;
    if (!signal || !this.sameAccount() || !this.o.session.isConnected() || !(this.o.network?.isOnline() ?? true)) return;
    this.savedMeanwhile.clear();
    const { scenes, complete } = await this.o.listScenes(signal).catch(() => ({ scenes: [], complete: false }));
    if (signal.aborted || !this.sameAccount()) return;
    this.listingIncomplete = !complete;
    if (complete) {
      this.named = new Set(scenes.map((scene) => scene.token));
      for (const token of new Set([...this.verified, ...this.jobs.keys(), ...this.problems.keys()])) {
        if (this.named.has(token) || this.savedMeanwhile.has(token)) continue;
        const job = this.jobs.get(token) ?? this.problems.get(token)?.job;
        if (job) this.tell(job, 'removed');
        this.verified.delete(token);
        this.problems.delete(token);
        this.jobs.delete(token);
      }
    }
    for (const { token, title, revision } of scenes) {
      if (signal.aborted || !this.sameAccount()) return;
      if (this.savedMeanwhile.has(token)) continue;
      const pending = this.jobs.get(token);
      if (pending?.dueAt === NEXT_CHECK && !complete) continue;
      if (pending && pending.dueAt !== NEXT_CHECK) {
        // A check that finishes during a download invalidates that attempt, even on undo.
        if (pending.revision !== revision || pending.title !== title) this.enqueue({ ...pending, title, revision, dueAt: 0 });
        continue;
      }
      let record = this.records.get(token);
      if (!record && !this.listed) {
        record = await withCopyLock(await sceneCopyId(token), async () => {
          const shared = await this.recordFor(token);
          if (shared) return shared;
          const older: SceneRecord = { state: 'left', revision };
          await this.remember(token, older);
          return older;
        });
        if (this.savedMeanwhile.has(token)) continue;
      }
      const unchanged = record?.revision === revision;
      const found = { token, title, revision, live: false, older: false, attempts: 0, dueAt: 0 };
      const problem = this.problems.get(token);
      if (record?.problem && unchanged) {
        if (!problem) this.problems.set(token, { job: found, detail: { token, name: sceneName(title), reason: record.problem } });
        continue;
      }
      const again = problem?.job.revision === revision;
      const retryFile = again && (problem.detail.reason === 'file-unreachable' || problem.detail.reason === 'missing-file');
      if (again && !retryFile && problem.detail.reason !== 'conflict') continue;
      // Older scenes explicitly retried by name no longer wait for a library copy.
      const older = record?.state === 'left' && !record.kept && unchanged && !(again && !problem.job.older);
      if (older && !this.importing()) continue;
      this.enqueue({ ...found, older, attempts: retryFile ? this.o.maxAttempts - 1 : 0 });
    }
    if (complete && !signal.aborted && this.sameAccount() && !this.listed) {
      await this.o.records.setListed();
      this.listed = true;
    }
  }

  private sameAccount(): boolean {
    return this.o.sameAccount?.() ?? true;
  }

  private importing(): boolean {
    const state = this.o.assets.importState();
    return state === 'running' || state === 'done';
  }

  /** An older scene whose turn waits while the library copy is paused. */
  private held(job: Job): boolean {
    return job.older && !this.importing();
  }

  private async remember(token: string, record: SceneRecord): Promise<void> {
    this.records.set(token, record);
    await this.o.records.put(token, record);
  }

  private enqueue(job: Job): void {
    this.verified.delete(job.token);
    this.problems.delete(job.token);
    this.jobs.set(job.token, job);
    this.changed();
  }

  // ---- copying ------------------------------------------------------------------------------

  private pump(): void {
    if (this.working || !this.lifecycle) return;
    this.working = this.work()
      .catch(() => undefined)
      .finally(() => {
        this.working = null;
        this.changed();
        this.wakeForNext();
      });
  }

  private next(): Job | undefined {
    const now = this.o.now();
    const due = [...this.jobs.values()].filter((job) => job.dueAt <= now && !this.held(job));
    return due.find((job) => job.live) ?? due[0];
  }

  private wakeForNext(): void {
    if (this.wake) clearTimeout(this.wake);
    this.wake = null;
    if (!this.lifecycle || this.pauseReason() !== null) return;
    const dueAt = Math.min(...[...this.jobs.values()].filter((job) => !this.held(job)).map((job) => Math.max(job.dueAt, this.store ? 0 : this.storeDueAt)));
    if (!Number.isFinite(dueAt)) return;
    this.wake = setTimeout(() => this.pump(), Math.max(0, dueAt - this.o.now()));
  }

  private async work(): Promise<void> {
    // Never on the caller's stack: a hosted save is not held up by what follows.
    await Promise.resolve();
    for (;;) {
      const signal = this.lifecycle?.signal;
      const job = this.next();
      if (!signal || !job || this.pauseReason() !== null || !(await this.openStore(signal))) return;
      const outcome = await this.copy(job, signal).catch((): Outcome => ({ kind: 'later' }));
      if (!this.lifecycle || !this.sameAccount()) return;
      // A successful write has already recorded its validators inside the lock.
      // Only the newest job can publish a result or retire the question.
      if (this.jobs.get(job.token) !== job) continue;
      if (outcome.kind === 'stopped') return;
      if (outcome.kind === 'waiting' || (outcome.kind === 'done' && signal.aborted)) {
        job.dueAt = NEXT_CHECK;
        continue;
      }
      if (outcome.kind === 'later') {
        if (signal.aborted) return;
        job.attempts++;
        job.dueAt = outcome.dueAt ?? this.o.now() + backoffDelay(job.attempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
        continue;
      }
      this.jobs.delete(job.token);
      if (outcome.kind === 'done') {
        this.verified.add(job.token);
        this.tell(job, null, outcome.name, outcome.keptBoth);
      } else if (outcome.kind === 'problem') {
        const { reason, pair, podName, cannotReplace } = outcome;
        const name = sceneName(job.title);
        const detail: SceneProblem = { token: job.token, name, reason: pair ? 'conflict' : reason };
        if (pair) {
          detail.hostedSavedAt = job.revision ? podTime(new Date(job.revision), this.o.now()) : undefined;
          detail.podSavedAt = pair.podSavedAt;
        }
        if (cannotReplace) detail.cannotReplace = true;
        if (podName && podName !== name) detail.podName = podName;
        this.problems.set(job.token, { job, detail, pair });
        this.tell(job, reason);
      } else if (outcome.kind === 'removed') {
        this.tell(job, 'removed');
      } else if (outcome.kind === 'kept') {
        this.tell(job, null, sceneName(job.title), undefined, true);
      }
      this.changed();
    }
  }

  private tell(job: Job, problem: SceneCopyFailure | null, name = sceneName(job.title), keptBoth?: true, keptPod?: true): void {
    if (!job.live) return;
    try {
      this.o.onSaved?.({ name, problem, ...(keptBoth && { keptBoth }), ...(keptPod && { keptPod }) }, job.token);
    } catch {
      // Telling the person must not stop the copier.
    }
  }

  private async openStore(signal: AbortSignal): Promise<boolean> {
    if (this.store) return true;
    if (this.o.now() < this.storeDueAt) return false;
    const opened = await this.o.openDocuments(signal).catch(() => null);
    if (signal.aborted) return false;
    if (!opened?.ok) {
      this.storeDueAt = this.o.now() + backoffDelay(++this.storeAttempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
      return false;
    }
    this.store = { docs: opened.store, root: opened.storageRoot };
    this.storeAttempts = 0;
    return true;
  }

  private async recordFor(token: string): Promise<SceneRecord | undefined> {
    const { records } = this.o;
    return records.get ? records.get(token) : (await records.load()).scenes.get(token);
  }

  private async copy(job: Job, signal: AbortSignal): Promise<Outcome> {
    const store = this.store;
    if (!store) return { kind: 'later' };
    job.listingIncomplete = false;
    // An unchanged revision can skip the download only after a verified pod read.
    const cached = this.records.get(job.token);
    const checkFirst = !job.live && cached?.state === 'copied' && cached.revision === job.revision;
    const download = checkFirst ? undefined : await this.hosted(job, signal);
    if (download?.kind === 'later' && !cached?.problem) return download;

    // All numbered copies, including their local write evidence, share one lock.
    return withCopyLock(await sceneCopyId(job.token), async (): Promise<Outcome> => {
      const record = await this.recordFor(job.token);
      if (!this.current(job, signal)) return { kind: 'stopped' };
      if (record) this.records.set(job.token, record);
      if (record?.problem) {
        if (!job.live && record.revision === job.revision) return { kind: 'problem', reason: record.problem };
        await this.remember(job.token, { ...record, revision: undefined, problem: undefined });
      }
      const result = download && download.kind !== 'source'
        ? download
        : await this.decide(job, store, record, signal, download);
      if (result.kind === 'problem' && (result.reason === 'too-large' || result.reason === 'unreadable-scene') && this.current(job, signal)) {
        await this.remember(job.token, { state: 'left', ...record, revision: job.revision, problem: result.reason });
      }
      return result;
    });
  }

  private current(job: Job, signal: AbortSignal): boolean {
    return !signal.aborted && this.jobs.get(job.token) === job && this.pauseReason() === null;
  }

  private incomplete(job: Job): Outcome {
    job.listingIncomplete = true;
    return { kind: 'later' };
  }

  private async hosted(job: Job, signal: AbortSignal): Promise<Outcome | Source> {
    if (!this.current(job, signal)) return { kind: 'stopped' };
    try {
      const { scenes, complete } = await this.o.listScenes(signal).catch(() => ({ scenes: [], complete: false }));
      if (!this.current(job, signal)) return { kind: 'stopped' };
      if (!complete) return this.incomplete(job);
      const latest = scenes.find((scene) => scene.token === job.token);
      if (!latest) return { kind: 'removed' };
      job.title = latest.title;
      job.revision = latest.revision;
      const json = await this.o.fetchScene(latest.url, MAX_SCENE_BYTES, signal);
      const scene = parseObject(json);
      const name = sceneName(job.title);
      if (!scene || !readPodScene({ schemaVersion: SCENE_POD_FORMAT, name, scene })) return { kind: 'problem', reason: 'unreadable-scene' };
      return { kind: 'source', scene, hash: await sceneHash(name, scene), createdAt: latest.createdAt };
    } catch (error) {
      if (!this.current(job, signal)) return { kind: 'stopped' };
      const kind = error instanceof BytesError ? error.kind : 'unavailable';
      if (kind === 'too-large') return { kind: 'problem', reason: 'too-large' };
      if (kind === 'gone' || kind === 'bad-url') return { kind: 'problem', reason: 'missing-file' };
      return job.attempts + 1 < this.o.maxAttempts ? { kind: 'later' } : { kind: 'problem', reason: 'file-unreachable' };
    }
  }

  /** Revalidate the hosted revision after waiting on the pod. Never replay the old download. */
  private async recheckHosted(job: Job, signal: AbortSignal): Promise<Outcome | undefined> {
    if (!this.current(job, signal)) return { kind: 'stopped' };
    const { scenes, complete } = await this.o.listScenes(signal).catch(() => ({ scenes: [], complete: false }));
    if (!this.current(job, signal)) return { kind: 'stopped' };
    if (!complete) return this.incomplete(job);
    const latest = scenes.find((scene) => scene.token === job.token);
    if (!latest) return { kind: 'removed' };
    if (latest.revision !== job.revision || latest.title !== job.title) return { kind: 'later', dueAt: this.o.now() };
    return undefined;
  }

  private async put(job: Job, docs: ProjectDocumentStore, signal: AbortSignal, input: ScenePut): Promise<Outcome | { kind: 'written'; value: ProjectSummary }> {
    const changed = await this.recheckHosted(job, signal);
    if (changed) return changed;
    // A save arriving during put cannot inherit the old answer. An outage
    // can retry it only after rechecking the exact pair in decide().
    const choice = job.choice;
    job.choice = undefined;
    const result = await docs.put({ ...input, signal });
    if (result.ok) return { kind: 'written', value: result.value };
    if (result.error.kind === 'offline' || isOutage(result.error)) job.choice = choice;
    return this.failure(job, result.error);
  }

  private async decide(job: Job, store: Store, record: SceneRecord | undefined, signal: AbortSignal, download?: Source): Promise<Outcome> {
    const { choice, token } = job;
    // Check the usual address first. List after the hosted check so a
    // restored sibling wins, and reuse that listing to verify unchanged reads.
    const known = record?.copyNumber ?? 0;
    const cached = await store.docs.get(await sceneCopyId(token, known), signal);
    if (!this.current(job, signal)) return { kind: 'stopped' };
    const changed = download && await this.recheckHosted(job, signal);
    if (changed && !job.listingIncomplete) return changed;
    const listed = await store.docs.list(signal).catch(() => null);
    if (!listed?.ok) return listed?.error.kind === 'exposed' ? this.failure(job, listed.error) : this.incomplete(job);
    const copyNumber = await latestCopy(token, store.root, listed.value, known);
    const copyId = await sceneCopyId(token, copyNumber);
    const keyAtNumber = await jsonHash(JSON.stringify([store.root, copyId]));
    const row = listed.value.find((entry) => entry.key === keyAtNumber);
    if (row?.state === 'damaged') return this.incomplete(job);
    const present = row?.state === 'ok';
    if (!this.current(job, signal)) return { kind: 'stopped' };
    // A lost read or update must not turn a retry of this revision into a create.
    if (download && (present || cached.ok) && record?.kept?.hash !== download.hash
      && (record?.revision !== job.revision || record?.state === 'left')) {
      await this.remember(token, { state: 'conflict', copyNumber, revision: job.revision, written: record?.written });
      if (!this.current(job, signal)) return { kind: 'stopped' };
    }
    if (changed) return changed; // An incomplete check can record presence but never authorize a write.
    store = { ...store, checkedKeys: new Set(listed.value.map((entry) => entry.key)) };
    const read = await this.read(job, store.docs, copyId, signal, known === copyNumber ? cached : undefined);
    if (read.kind !== 'read') return read;
    if (!this.current(job, signal)) return { kind: 'stopped' };
    const existing = read.document;
    if ((!existing && present) || (existing && existing.key !== row?.key)) return this.incomplete(job);
    const verifiedByList = cached.ok && cached.value === existing && present && sameProjectVersion(row.version, existing.version);
    const own = existing && record?.written?.key === existing.key && sameProjectVersion(record.written.version, existing.version)
      && !Object.hasOwn(existing.content, 'artcraftKept') && await isUntouchedScene(existing.content, existing.description, copyId);
    // A fresh pod read and the same hosted revision can spare a download, never authorize a write.
    if (!download && record?.state === 'copied' && job.revision === record.revision) {
      if (!existing) return { kind: 'missing' };
      if (own && readPodScene(existing.content) && await matches(job, existing, copyNumber, record.hash)) {
        if (!verifiedByList && !await this.confirmed(job, store.docs, existing, signal)) return { kind: 'waiting' };
        return { kind: 'done', name: sceneName(existing.description.name) };
      }
    }
    const source = download ?? await this.hosted(job, signal);
    if (source.kind !== 'source') return source;
    if (!existing) {
      if (record?.kept?.hash === source.hash || (record?.state === 'copied' && record.revision === job.revision)) return { kind: 'missing' };
      // Another computer may already have copied this revision before the
      // artist deleted it. A reader catching up cannot order those events.
      if (!job.live && record?.state === 'copied' && !this.writtenHere.has(token)) {
        await this.remember(token, { ...record, state: 'conflict', revision: job.revision });
        return { kind: 'problem', reason: 'copy-changed' };
      }
      if (choice || (record?.state === 'conflict' && record.revision === job.revision)) return { kind: 'problem', reason: 'copy-changed' };
      return this.write(job, store, source, copyNumber, signal);
    }

    const { key, description, content, version } = existing;
    const { hash } = source;
    const isScene = description.schemaVersion === SCENE_POD_FORMAT && content['schemaVersion'] === SCENE_POD_FORMAT && content['copyId'] === copyId;
    if (description.schemaVersion === SCENE_POD_FORMAT && (!isScene || !readPodScene(content))) return { kind: 'problem', reason: 'unreadable-copy' };
    if (isScene && await matches(job, existing, copyNumber, hash)) {
      // A match is evidence of presence only. Preserve the last actual writer's validators.
      if (!own) this.writtenHere.delete(token);
      await this.remember(token, { state: 'copied', copyNumber, revision: job.revision, hash, written: record?.written });
      if (!verifiedByList && !await this.confirmed(job, store.docs, existing, signal)) return { kind: 'waiting' };
      return { kind: 'done', name: sceneName(description.name) };
    }

    const ask = async (): Promise<Outcome> => {
      const changed = await this.recheckHosted(job, signal);
      if (changed) return changed;
      await this.remember(token, { state: 'conflict', copyNumber, revision: job.revision, written: record?.written });
      return { kind: 'problem', reason: 'conflict', pair: { key, version, hash, podSavedAt: podTime(description.dateModified, this.o.now()) },
        ...(isScene ? { podName: sceneName(description.name) } : { cannotReplace: true }) };
    };
    if (!choice) {
      if (record?.copyNumber === copyNumber && record.kept?.hash === hash && sameProjectVersion(record.kept.version, version)) return { kind: 'kept' };
      if (!own) return ask();
    } else if (choice.key !== key || choice.hash !== hash || !sameProjectVersion(choice.version, version)) {
      return ask();
    }
    if (!choice || choice.action === 'replace') {
      if (!isScene) return ask();
      return this.write(job, store, source, copyNumber, signal, existing);
    }

    // Change the kept document's version BEFORE creating its sibling. A stale writer
    // on any other computer can no longer replace it with the old validators.
    let kept = existing;
    if (isScene) {
      const marked = { ...content, artcraftKept: { action: choice.action, id: crypto.randomUUID() } };
      const result = await this.put(job, store.docs, signal, {
        localId: copyId, ifMatch: version, json: JSON.stringify(marked), keepDescription: existing.descriptionUrl, checkedKeys: store.checkedKeys,
        name: description.name ?? sceneName(job.title), schemaVersion: SCENE_POD_FORMAT, hasPart: description.hasPart ?? [],
        dateCreated: description.dateCreated ?? new Date(this.o.now()), dateModified: description.dateModified ?? new Date(this.o.now()),
      });
      if (result.kind !== 'written') return result;
      kept = { ...result.value, content: marked };
      if (choice.action === 'leave') {
        await this.remember(token, { state: 'left', copyNumber, revision: job.revision, kept: { hash, version: kept.version } });
        return await this.confirmed(job, store.docs, kept, signal) ? { kind: 'kept' } : { kind: 'waiting' };
      }
    }
    if (choice.action !== 'both') return ask();
    return this.write(job, store, source, copyNumber + 1, signal, undefined, kept);
  }

  private async confirmed(job: Job, docs: ProjectDocumentStore, expected: ProjectSummary, signal: AbortSignal): Promise<boolean> {
    if (!this.current(job, signal)) return false;
    const result = await docs.get({ key: expected.key }, signal).catch(() => null);
    return this.current(job, signal) && !!result?.ok && result.value.key === expected.key && sameProjectVersion(result.value.version, expected.version);
  }

  private async write(job: Job, store: Store, source: Source, copyNumber: number, signal: AbortSignal, replace?: ProjectDocument, kept?: ProjectDocument): Promise<Outcome> {
    const { docs, root } = store;
    const copyId = await sceneCopyId(job.token, copyNumber);
    const now = new Date(this.o.now());
    const title = !job.title?.trim() && replace ? sceneName(replace.description.name) : sceneCopyName(job.title, copyNumber);
    const document = await buildPodScene({
      copyId, title, scene: source.scene,
      hasPart: sceneParts(source.scene, (token) => this.o.assets.stateOf(token), root),
      createdAt: replace?.description.dateCreated ?? source.createdAt ?? now,
      savedAt: now,
    });
    const result = await this.put(job, docs, signal, {
      localId: copyId, name: document.name, hasPart: document.hasPart, dateCreated: document.createdAt, checkedKeys: store.checkedKeys,
      // Old clients preserve this listed hint on rename. Never displace an artist's own type.
      additionalType: copyNumber && replace?.description.additionalType === undefined ? `artcraft-scene-copy/${copyNumber}` : undefined,
      dateModified: document.savedAt, schemaVersion: SCENE_POD_FORMAT, json: document.json, ifMatch: replace?.version,
    });
    if (result.kind !== 'written') return result;
    // Persist a successful response even if a disconnect, newer save or stop raced it.
    const { key, version } = result.value;
    const saved: SceneRecord = { state: 'copied', copyNumber, revision: job.revision, hash: source.hash, written: { key, version } };
    if (kept) {
      // A restart between the two reads must not turn one verified copy into two.
      await this.remember(job.token, { ...saved, problem: 'both-unverified' });
      const [first, second] = await Promise.all([docs.get({ key: kept.key }, signal), docs.get(copyId, signal)]);
      if (!second.ok || !first.ok || first.value.key !== kept.key || second.value.key !== key
        || !sameProjectVersion(first.value.version, kept.version) || !sameProjectVersion(second.value.version, version)
        || JSON.stringify(first.value.content) !== JSON.stringify(kept.content) || JSON.stringify(second.value.content) !== document.json) {
        // Only a readable, different version can be offered as a new choice.
        if (second.ok && second.value.key === key && second.value.description.schemaVersion === SCENE_POD_FORMAT
          && second.value.content['copyId'] === copyId && readPodScene(second.value.content)
          && !(await matches(job, second.value, copyNumber, source.hash))) {
          const changed = await this.recheckHosted(job, signal);
          if (changed) return changed;
          await this.remember(job.token, { ...saved, state: 'conflict' });
          return { kind: 'problem', reason: 'both-unverified', pair: { key, version: second.value.version, hash: source.hash,
            podSavedAt: podTime(second.value.description.dateModified, this.o.now()) }, podName: sceneName(second.value.description.name) };
        }
        return { kind: 'problem', reason: 'both-unverified' };
      }
    }
    await this.remember(job.token, saved);
    // Keep the receipt even if the pod copy vanished or ArtCraft moved on during the write.
    if (!this.current(job, signal)) return { kind: 'waiting' };
    if (!kept) {
      const copy = await docs.get(copyId, signal).catch(() => null);
      if (!this.current(job, signal) || !copy?.ok || copy.value.key !== key || !sameProjectVersion(copy.value.version, version)) return { kind: 'waiting' };
    }
    const hosted = await this.o.listScenes(signal).catch(() => null);
    const latest = hosted?.scenes.find((scene) => scene.token === job.token);
    if (!hosted?.complete || !latest || latest.revision !== saved.revision || latest.title !== job.title) return { kind: 'waiting' };
    if (this.current(job, signal)) this.writtenHere.add(job.token);
    return { kind: 'done', name: title, ...(kept?.description.schemaVersion === SCENE_POD_FORMAT && { keptBoth: true }) };
  }

  private async read(job: Job, docs: ProjectDocumentStore, copyId: string, signal: AbortSignal, cached?: Awaited<ReturnType<ProjectDocumentStore['get']>>): Promise<Outcome | { kind: 'read'; document?: ProjectDocument }> {
    let found = cached ?? await docs.get(copyId, signal);
    if (!found.ok && found.error.reason === 'description-pending') {
      // A write was cut short, or another window or computer is writing: leave a recent one alone.
      const progress = found.error.lastProgressAt ?? found.error.startedAt;
      if (progress !== undefined && this.o.now() - progress < this.o.recoverAfterMs) return { kind: 'later', dueAt: progress + this.o.recoverAfterMs };
      if (signal.aborted || this.pauseReason() !== null) return { kind: 'stopped' };
      const recovered = await docs.recover(copyId, signal);
      found = recovered.ok ? await docs.get(copyId, signal) : { ok: false, error: recovered.error };
    }
    if (found.ok) return { kind: 'read', document: found.value };
    return found.error.kind === 'not-found' ? { kind: 'read' } : this.failure(job, found.error);
  }

  private failure(job: Job, error: MediaStoreError): Outcome {
    if (error.kind === 'conflict' && !job.attempts) return { kind: 'later', dueAt: this.o.now() };
    if (error.kind === 'exposed') {
      this.block(error.reason === 'library-exposed' ? 'exposed' : 'exposure-unknown');
      return { kind: 'stopped' };
    }
    if (error.kind === 'too-large') {
      const refusal = podRefusal(error);
      return { kind: 'problem', reason: refusal === undefined ? 'too-large' : refusal === 'no-space' ? 'pod-full' : 'too-large-for-pod' };
    }
    if (UNREADABLE.has(error.reason)) return { kind: 'problem', reason: 'unreadable-copy' };
    if (error.kind === 'forbidden') this.store = null; // a refreshed session may help
    // An outage is tried again for as long as it lasts. A copy that changed under this write is read again.
    if (error.kind === 'offline' || isOutage(error)) return { kind: 'later' };
    job.refusals = (job.refusals ?? 0) + 1;
    if (job.refusals < this.o.maxAttempts) return { kind: 'later' };
    return { kind: 'problem', reason: error.kind === 'forbidden' ? 'forbidden' : 'store' };
  }

  // ---- pauses -------------------------------------------------------------------------------

  private pauseReason(): PauseReason | null {
    if (!this.lifecycle || !this.sameAccount()) return 'stopped';
    if (!this.o.session.isConnected()) return 'session';
    if (this.o.network && !this.o.network.isOnline()) return 'offline';
    return this.o.assets.paused() ?? this.blocked;
  }

  /** The pod library is not confirmed private. An unanswered check is asked again; an answer waits for the person. */
  private block(reason: 'exposed' | 'exposure-unknown'): void {
    this.blocked = reason;
    if (reason !== 'exposure-unknown') return;
    const signal = this.lifecycle?.signal;
    setTimeout(() => {
      if (signal?.aborted !== false || this.blocked !== 'exposure-unknown') return;
      this.blocked = null;
      this.pump();
    }, backoffDelay(++this.blockedChecks, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random));
  }

  private liftBlock(): void {
    this.blocked = null;
    this.blockedChecks = 0;
  }

  private onAssetsChanged(): void {
    const paused = this.o.assets.paused();
    const importState = this.o.assets.importState();
    if (paused === this.lastPause && importState === this.lastImport) return;
    if (paused !== this.lastPause) this.liftBlock();
    const started = importState !== this.lastImport && this.importing();
    this.lastPause = paused;
    this.lastImport = importState;
    // Stopping the library copy drops the older scenes that were not copied yet; they stay `left`.
    if (importState === 'cancelled') for (const job of [...this.jobs.values()]) if (job.older) this.jobs.delete(job.token);
    this.changed();
    if (started) void this.checkLibrary();
    this.pump();
  }

  private onConnectionChanged(): void {
    if (!this.lifecycle) return;
    const connected = this.o.session.isConnected() && (this.o.network?.isOnline() ?? true);
    this.writtenHere.clear();
    // What is in flight belongs to the connection that went.
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    this.store = null;
    this.storeDueAt = 0;
    this.liftBlock();
    this.changed();
    if (connected) void this.idle().then(() => this.checkLibrary());
  }

  private changed(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The pod holds something at the scene's place that is not a readable document. */
const UNREADABLE: ReadonlySet<string> = new Set(['description-invalid', 'invalid-input', 'type-mismatch', 'payload-too-large', 'no-validator']);

/** Compare both stored names and the entire readable scene under its hosted name.
 * A previous match and this computer's last write can refer to different versions. */
async function matches(job: Job, document: ProjectDocument, copyNumber: number, hash?: string): Promise<boolean> {
  const title = job.title?.trim() ? sceneCopyName(job.title, copyNumber) : sceneName(document.description.name);
  return hash !== undefined && document.description.name === title && document.content['name'] === title
    && (await sceneHash(sceneName(job.title), document.content['scene']).catch(() => null)) === hash;
}

// A renamed legacy sibling can lose every number hint, including after a failed
// directory read. Check a bounded gap locally against the listed keys, without
// sending a request per number. Newer copies also carry their number on the pod.
const LEGACY_COPY_WINDOW = 64;

/** Every matching key extends the search, even if the copy was renamed.
 * The description and title only suggest numbers. The key must belong to this scene. */
async function latestCopy(token: string, root: string, listed: (ProjectListItem & { description?: ProjectSummary['description'] })[], known: number): Promise<number> {
  const keys = new Set(listed.map((item) => item.key));
  if (!keys.size) return known;
  const numbers = new Set<number>();
  const includeAfter = (n: number) => {
    for (let offset = 1; offset <= LEGACY_COPY_WINDOW; offset++) numbers.add(n + offset);
  };
  includeAfter(known);
  for (const item of listed) {
    if (!item.description) continue;
    const hint = Number(/^artcraft-scene-copy\/(\d+)$/.exec(item.description.additionalType ?? '')?.[1]);
    if (Number.isSafeInteger(hint)) numbers.add(hint);
    const number = Number(/\(from ArtCraft (\d+)\)$/.exec(item.description.name ?? '')?.[1]);
    if (Number.isSafeInteger(number)) numbers.add(number);
  }
  for (const number of numbers) {
    if (number <= known) continue;
    const id = await sceneCopyId(token, number);
    // ProjectDocumentStore derives keys from [storage root, local id].
    if (keys.has(await jsonHash(JSON.stringify([root, id])))) {
      known = number;
      includeAfter(number);
    }
  }
  return known;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
