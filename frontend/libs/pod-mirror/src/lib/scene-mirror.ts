// AUTHORED-BY Claude Opus 5.6
import type { MediaStoreError } from '@jeswr/pod-media-store';
import type { ProjectDocument, ProjectDocumentStore, ProjectVersion } from '@jeswr/pod-media-store/documents';
import { type OpenDocumentsResult, isOutage, sameProjectVersion, withCopyLock } from './board-mirror.js';
import { BytesError } from './bytes.js';
import { backoffDelay, podRefusal } from './mirror.js';
import { buildPodScene, isUntouchedScene, readPodScene, SCENE_POD_FORMAT, sceneCopyId, sceneCopyName, sceneHash, sceneName, sceneParts } from './scene-content.js';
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
  onSaved?(outcome: { name: string; problem: SceneCopyFailure | null; keptBoth?: true }, token: string): void;
  listIntervalMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxAttempts?: number;
  recoverAfterMs?: number;
  now?: () => number;
  random?: () => number;
}

interface Job {
  token: string;
  title: string | null;
  /** The person saved it in this window; they are told how it went. */
  live: boolean;
  /** Made before the first connection: copied only as part of the library. */
  older: boolean;
  /** Only the first attempt can use the snapshot from a save or a library check. */
  source?: { json: string } | { url: string };
  revision?: string;
  createdAt?: Date;
  attempts: number;
  /** Tries the pod refused, apart from those an outage cost. */
  refusals?: number;
  dueAt: number;
  /** The conflict of this job, for the person's answer: the scene's hash. */
  hash?: string;
  /** The document in conflict, when a separate copy has already been made. */
  copyNumber?: number;
  /** Only for the two versions the person decided about. */
  choice?: { action: 'replace' | 'both'; version: ProjectVersion; hash: string };
}

/** The store's own limit for a document. */
const MAX_SCENE_BYTES = 2 * 1024 * 1024;
/** Bound the search on a new computer even if a pod keeps supplying modified documents. */
const MAX_COPY_LOOKUPS = 16;

const DEFAULTS = { listIntervalMs: 10 * 60_000, baseDelayMs: 5000, maxDelayMs: 5 * 60_000, maxAttempts: 6, recoverAfterMs: 20_000 };

type Outcome =
  | { kind: 'done'; copyNumber: number; name: string; written?: SceneRecord['written'] }
  | { kind: 'kept' }
  | { kind: 'stopped' }
  | { kind: 'later'; dueAt?: number }
  | { kind: 'problem'; reason: SceneCopyFailure; version?: ProjectVersion; hash?: string; podName?: string; cannotReplace?: true };

export type SceneRetryAction = 'retry' | 'replace' | 'leave' | 'both';

export class SceneMirror {
  private readonly o: typeof DEFAULTS & { now: () => number; random: () => number } & SceneMirrorOptions;
  private readonly jobs = new Map<string, Job>();
  private readonly problems = new Map<string, { job: Job; detail: SceneProblem; version?: ProjectVersion }>();
  private records = new Map<string, SceneRecord>();
  private listed = false;
  /** What the last complete listing named; null before there was one. */
  private named: ReadonlySet<string> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribers: (() => void)[] = [];
  private lifecycle: AbortController | null = null;
  private store: { docs: ProjectDocumentStore; root: string } | null = null;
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
    // Recheck legacy hash-only matches once, even when the hosted revision is unchanged.
    for (const [token, record] of scenes) {
      if (record.state === 'copied' && record.hash && !record.written && !record.problem) {
        this.records.set(token, { state: 'left', copyNumber: record.copyNumber });
      }
    }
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
  sceneSaved({ token, title, json }: SavedScene): void {
    if (!this.lifecycle || token === '' || !this.sameAccount()) return;
    this.savedMeanwhile.add(token);
    this.enqueue({ token, title, source: { json }, live: true, older: false, attempts: 0, dueAt: 0 });
    this.pump();
  }

  /**
   * The person's retry. For a conflict only `replace` permits overwriting, and only the copy they were
   * asked about. `leave` keeps that copy, `both` adds the ArtCraft version beside it.
   */
  retry(token: string, action: SceneRetryAction = 'retry'): void {
    const problem = this.problems.get(token);
    if (action !== 'retry' && (problem?.detail.reason !== 'conflict' || !problem.version || !problem.job.hash)) return;
    if (action === 'replace' && problem?.detail.cannotReplace) return;
    if (problem) this.savedMeanwhile.add(token);
    if (action === 'leave') {
      const { job, version } = problem ?? {};
      if (!version || !job?.hash) return;
      this.problems.delete(token);
      const { revision, hash } = job;
      void this.remember(token, { ...this.records.get(token), state: 'left', copyNumber: job.copyNumber, problem: undefined, revision, kept: { hash, version } }).catch(() => undefined);
      this.changed();
      return;
    }
    this.liftBlock();
    if (problem) {
      const { job, version } = problem;
      // What was remembered of this version is asked again; until it is known, the scene counts as changed.
      const record = this.records.get(token);
      if (record?.problem) void this.remember(token, { ...record, revision: undefined, problem: undefined }).catch(() => undefined);
      const choice = action !== 'retry' && version && job.hash ? { action, version, hash: job.hash } : job.choice;
      this.enqueue({ ...job, source: undefined, choice, older: false, attempts: 0, refusals: 0, dueAt: 0 });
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
    let saved = 0;
    let older = 0;
    for (const [token, record] of this.records) {
      if (record.problem || this.problems.has(token) || this.jobs.has(token)) continue;
      if (record.state === 'copied') saved++;
      // A scene deleted in ArtCraft is no longer one that "Copy my library" could add.
      else if (record.revision !== undefined && !record.kept && (this.named?.has(token) ?? true)) older++;
    }
    this.cached = {
      version: this.version,
      paused,
      recheckable: paused !== null && paused === this.blocked,
      saved,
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
    this.savedMeanwhile = new Set([...this.jobs.values()].filter((job) => job.live || job.choice).map((job) => job.token));
    const { scenes, complete } = await this.o.listScenes(signal);
    for (const scene of scenes) {
      if (signal.aborted || !this.sameAccount()) return;
      if (this.savedMeanwhile.has(scene.token)) continue;
      let record = this.records.get(scene.token);
      if (!record && !this.listed) {
        record = { state: 'left', revision: scene.revision };
        await this.remember(scene.token, record);
      }
      if (this.jobs.get(scene.token)?.revision === scene.revision) continue;
      const unchanged = record?.revision === scene.revision;
      const found = { token: scene.token, title: scene.title, revision: scene.revision, createdAt: scene.createdAt, live: false, attempts: 0, dueAt: 0 };
      if (record?.problem && unchanged) {
        if (!this.problems.has(scene.token)) {
          const detail = { token: scene.token, name: sceneName(scene.title), reason: record.problem };
          this.problems.set(scene.token, { job: { ...found, older: false }, detail });
        }
        continue;
      }
      if ((record?.state === 'copied' || record?.kept) && unchanged) continue;
      const problem = this.problems.get(scene.token);
      const again = problem?.job.revision === scene.revision;
      if (again && problem?.detail.reason !== 'file-unreachable' && problem?.detail.reason !== 'missing-file') continue;
      // An older one the person asked for by name (`retry`) does not wait for the library copy.
      const older = record?.state === 'left' && unchanged && !(again && problem?.job.older === false);
      if (older && !this.importing()) continue;
      this.enqueue({ ...found, source: { url: scene.url }, older, ...(again ? { attempts: this.o.maxAttempts - 1 } : {}) });
    }
    if (signal.aborted || !this.sameAccount() || !complete) return;
    this.named = new Set(scenes.map((scene) => scene.token));
    if (!this.listed) {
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
        // Even a first attempt can have waited through a pause or a disconnected session.
        for (const pending of this.jobs.values()) pending.source = undefined;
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
      if (signal.aborted) return;
      // A newer save took its place while this one was written.
      const current = this.jobs.get(job.token) === job;
      if (outcome.kind === 'done') {
        if (current) this.jobs.delete(job.token);
        // Unknown for a save made here: the next check of the library reads it once and finds it equal.
        await this.remember(job.token, {
          state: 'copied', copyNumber: outcome.copyNumber, revision: job.revision, written: outcome.written,
        }).catch(() => undefined);
        if (current) this.tell(job, null, outcome.name, outcome.copyNumber);
      } else if (outcome.kind === 'kept') {
        if (current) this.jobs.delete(job.token);
        const record = this.records.get(job.token);
        if (record && job.revision !== undefined) await this.remember(job.token, { ...record, revision: job.revision }).catch(() => undefined);
      } else if (outcome.kind === 'stopped') {
        this.changed();
        return;
      } else if (outcome.kind === 'problem') {
        const { reason } = outcome;
        if (current && reason === 'conflict') {
          // Store the target, never a permission to replace it. A restart reads both
          // versions again so that the answer applies to what is actually there.
          await this.remember(job.token, { state: 'conflict', copyNumber: job.copyNumber }).catch(() => undefined);
        } else if (current && job.revision !== undefined && (reason === 'too-large' || reason === 'unreadable-scene')) {
          await this.remember(job.token, { state: 'left', ...this.records.get(job.token), revision: job.revision, problem: reason }).catch(() => undefined);
        }
        if (current && this.jobs.get(job.token) === job) {
          this.jobs.delete(job.token);
          // A failure writing the new copy can be retried. A new conflict
          // needs a fresh decision, as does any destructive replacement.
          const choice = reason !== 'conflict' && reason !== 'copy-changed' && job.choice?.action === 'both' ? job.choice : undefined;
          const name = sceneName(job.title);
          const detail: SceneProblem = { token: job.token, name, reason };
          if (outcome.cannotReplace) detail.cannotReplace = true;
          if (outcome.podName && outcome.podName !== name) detail.podName = outcome.podName;
          this.problems.set(job.token, {
            job: { ...job, choice, hash: outcome.hash },
            detail, version: outcome.version,
          });
          this.tell(job, outcome.reason);
        }
      } else {
        job.attempts++;
        job.dueAt = outcome.dueAt ?? this.o.now() + backoffDelay(job.attempts, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
      }
      this.changed();
    }
  }

  private tell(job: Job, problem: SceneCopyFailure | null, name = sceneName(job.title), savedCopy?: number): void {
    const both = job.choice?.action === 'both';
    if (!job.live && !both) return;
    job.live = false; // once per save
    try {
      this.o.onSaved?.({ name, problem, ...(both && !problem && savedCopy !== job.copyNumber ? { keptBoth: true } : {}) }, job.token);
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

  private async copy(job: Job, signal: AbortSignal): Promise<Outcome> {
    const store = this.store;
    if (!store) return { kind: 'later' };
    let source = job.source;
    job.source = undefined;
    let json: string;
    try {
      // A decision or an outage can outlive both the accepted save and its download URL.
      // Ask ArtCraft for the current file before comparing the two versions again.
      if (!source) {
        const { scenes, complete } = await this.o.listScenes(signal);
        if (signal.aborted || this.pauseReason() !== null) return { kind: 'stopped' };
        if (!complete) throw new BytesError('unavailable');
        const latest = scenes.find((scene) => scene.token === job.token);
        if (!latest) return { kind: 'problem', reason: 'missing-file' };
        job.title = latest.title;
        job.revision = latest.revision;
        job.createdAt = latest.createdAt;
        source = { url: latest.url };
      }
      json = 'json' in source ? source.json : await this.o.fetchScene(source.url, MAX_SCENE_BYTES, signal);
    } catch (error) {
      const kind = error instanceof BytesError ? error.kind : 'unavailable';
      if (kind === 'too-large') return { kind: 'problem', reason: 'too-large' };
      if (kind === 'gone' || kind === 'bad-url') return { kind: 'problem', reason: 'missing-file' };
      return job.attempts + 1 < this.o.maxAttempts ? { kind: 'later' } : { kind: 'problem', reason: 'file-unreachable' };
    }
    const scene = parseObject(json);
    const name = sceneName(job.title);
    // Even an exact match on the pod must be a scene that Open from my pod can read.
    if (!scene || !readPodScene({ schemaVersion: SCENE_POD_FORMAT, name, scene })) return { kind: 'problem', reason: 'unreadable-scene' };
    const hash = await sceneHash(name, scene);
    const copyNumber = job.copyNumber ?? this.records.get(job.token)?.copyNumber ?? 0;
    // All the versions of one hosted scene share a lock.
    const original = await sceneCopyId(job.token);
    return withCopyLock(original, () => this.write(job, scene, hash, copyNumber, original, store, signal));
  }

  private async write(job: Job, scene: Record<string, unknown>, hash: string, copyNumber: number, original: string, store: { docs: ProjectDocumentStore; root: string }, signal: AbortSignal): Promise<Outcome> {
    const { docs, root } = store;
    let copyId = copyNumber ? await sceneCopyId(job.token, copyNumber) : original;
    const read = await this.read(job, docs, copyId, signal);
    if (read.kind !== 'read') return read;
    let existing = read.document;
    const { choice } = job;
    if (!existing && choice) return { kind: 'problem', reason: 'copy-changed' };
    const record = this.records.get(job.token);
    let title = sceneCopyName(job.title, copyNumber);
    for (let lookups = 0; existing; lookups++) {
      const { content, description, version } = existing;
      // A matching read can retain proof of a write. It can never supply it.
      const written = record?.state === 'copied' && record.written?.key === existing.key && sameProjectVersion(record.written.version, version)
        ? record.written : undefined;
      const isScene = description.schemaVersion === SCENE_POD_FORMAT && content['schemaVersion'] === SCENE_POD_FORMAT && content['copyId'] === copyId;
      const conflict = (): Outcome => {
        job.copyNumber = copyNumber;
        return { kind: 'problem', reason: 'conflict', version, hash, ...(isScene ? { podName: sceneName(description.name) } : { cannotReplace: true }) };
      };
      // An undo can resolve even an unanswered question. Compare the title as displayed on
      // the pod, including any suffix, and the scene itself under its hosted name.
      if (!job.title?.trim()) title = sceneName(description.name);
      if (isScene && description.name === title && content['name'] === title &&
          (await sceneHash(sceneName(job.title), content['scene']).catch(() => null)) === hash) {
        return { kind: 'done', copyNumber, name: title, written };
      }

      if (choice) {
        // Keep both authorizes one new copy. A different file already there needs its own answer.
        if (lookups > 0 || choice.hash !== hash || !sameProjectVersion(choice.version, version)) return conflict();
        if (choice.action === 'replace') {
          if (!isScene) return conflict();
          break;
        }
      } else {
        if (record?.kept?.hash === hash && sameProjectVersion(record.kept.version, version)) return { kind: 'kept' };
        if (record?.kept || record?.state === 'conflict' || lookups >= MAX_COPY_LOOKUPS) return conflict();
      }

      if (signal.aborted || this.pauseReason() !== null) return { kind: 'stopped' };
      const nextId = await sceneCopyId(job.token, copyNumber + 1);
      const next = await this.read(job, docs, nextId, signal);
      if (next.kind !== 'read') return next;
      // Follow a separate copy if one exists. A gap alone never authorizes replacement.
      if (!next.document && !choice) {
        if (written && await isUntouchedScene(content, description, copyId)) break;
        return conflict();
      }
      copyId = nextId;
      copyNumber++;
      title = sceneCopyName(job.title, copyNumber);
      existing = next.document;
    }

    const now = new Date(this.o.now());
    const document = await buildPodScene({
      copyId,
      title,
      scene,
      hasPart: sceneParts(scene, (token) => this.o.assets.stateOf(token), root),
      createdAt: existing?.description.dateCreated ?? job.createdAt ?? now,
      savedAt: now,
    });
    // A sign-out, or a pause of the asset mirror, may have come meanwhile.
    if (signal.aborted || this.pauseReason() !== null) return { kind: 'stopped' };
    if (this.jobs.get(job.token) !== job) return { kind: 'later' };
    const written = await docs.put({
      localId: copyId,
      name: document.name,
      hasPart: document.hasPart,
      dateCreated: document.createdAt,
      dateModified: document.savedAt,
      schemaVersion: SCENE_POD_FORMAT,
      json: document.json,
      ...(existing ? { ifMatch: existing.version } : {}),
      signal,
    });
    if (!written.ok) return this.failure(job, written.error);
    const { key, version } = written.value;
    return { kind: 'done', copyNumber, name: title, written: { key, version } };
  }

  private async read(job: Job, docs: ProjectDocumentStore, copyId: string, signal: AbortSignal): Promise<Outcome | { kind: 'read'; document?: ProjectDocument }> {
    let found = await docs.get(copyId, signal);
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

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
