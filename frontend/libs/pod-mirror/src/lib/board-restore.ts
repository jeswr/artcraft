// AUTHORED-BY Claude Opus 5.5
import type { MediaStoreError } from '@jeswr/pod-media-store';
import type { ProjectDocument, ProjectDocumentStore, ProjectVersion } from '@jeswr/pod-media-store/documents';
import { BOARD_POD_FORMAT, type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot, isLastSaved, jsonHash, sameAsPodCopy } from './board-content.js';
import type { BoardJournal, BoardRecord, BoardRecordPatch } from './board-journal.js';
import { sameProjectVersion, withCopyLock } from './board-mirror.js';
import {
  type HostedTwin,
  keepLocalMedia,
  type LocalBoardParts,
  pairedHostedTokens,
  parsePodBoardContent,
  type RestoreReport,
  toLocalBoard,
  validatedAssets,
  validatedCopyId,
} from './board-restore-content.js';
import { savedAssetIri } from './boards.js';
import type { JournalRecord } from './journal.js';
import { classify } from './mapping.js';
import { SCENE_POD_FORMAT } from './scene-content.js';
import type { HostedClient, ItemState, MirrorAccount } from './types.js';

/**
 * Design phase 3, step 3: "Boards on my pod". Lists the ArtCraft boards on the pod and brings one
 * back to this computer, paired with the SAME pod document (restore design 2.2 and 2.6):
 *
 * - The copy id comes from this computer's journal (a row for the same description), or from the
 *   JSON's `copyId` once the store proves it (`get(copyId)` answers the listed document, with the same
 *   validators). Neither: the board is not brought back here, and no second copy is ever made.
 * - Under the copy lock, the journal is written BEFORE the board enters the library, with the
 *   validators read at restore. A restore never claims authorship: `writtenJsonHash` is kept only when
 *   the row already held the hash of the pod's JSON, so the first conflict after someone else's edit
 *   asks the person. `writtenHash` is set only when the restored board projects to exactly the pod's
 *   JSON, name and members: then the copier makes no request at all.
 *
 * Only the store's `list` and `get` are used: nothing here writes to the pod.
 */

/** At most this many boards are offered; the rest are counted. */
export const MAX_LISTED_BOARDS = 200;

declare const handleBrand: unique symbol;

/**
 * One listed board, as an opaque object (not a string or a key): only `restorePodBoard` can read
 * where it is, so a row can be shown but never followed.
 */
export interface PodBoardHandle {
  readonly [handleBrand]: true;
}

const handles = new WeakMap<PodBoardHandle, { key: string; descriptionUrl: string }>();

function mintHandle(key: string, descriptionUrl: string): PodBoardHandle {
  const handle = Object.freeze({}) as PodBoardHandle;
  handles.set(handle, { key, descriptionUrl });
  return handle;
}

/** How a listed board stands on this computer. */
export type PodBoardRowState =
  | 'can-restore'
  /** A board paired with this copy is in the local library (`boardId`). */
  | 'here'
  /** The person deleted the board in ArtCraft; its pod copy is waiting to be removed (D2). */
  | 'deleting'
  /** Paired on this computer with another ArtCraft account. */
  | 'other-account';

/** One board on the pod. No URL or key: `handle` is the only way back to it. */
export interface PodBoardRow {
  handle: PodBoardHandle;
  /** The description's name, at most 200 characters; plain text, never markup. */
  name: string;
  /** The description's `dateModified`, when it has one between 2020 and a day from now. */
  savedAt?: Date;
  /** How many pictures and videos the board names on the pod (`hasPart`). */
  media: number;
  state: PodBoardRowState;
  /** The local board, for `here`. */
  boardId?: string;
  /**
   * For `here`: the pod copy is not the one this computer last saved or opened, or the board already
   * waits for a choice between the two. `takePodVersion` brings the pod's version.
   */
  changed?: boolean;
}

export type PodReadFailure = 'offline' | 'forbidden' | 'failed';

export type PodBoardList =
  | {
      ok: true;
      rows: PodBoardRow[];
      /** Other documents in the folder: not ArtCraft boards of this format. */
      notBoards: number;
      /** Documents still being written by another window or computer. */
      pending: number;
      /** Documents the store could not read. */
      unreadable: number;
      /** Boards past `MAX_LISTED_BOARDS`. */
      more: number;
    }
  | { ok: false; reason: PodReadFailure };

export interface BoardRestoreDeps {
  /** The pod WebID, and the signed-in ArtCraft account's user id (null: none, restore refused, D1). */
  account: { webId: string; ownerId: string | null };
  journal: BoardJournal;
  store: Pick<ProjectDocumentStore, 'list' | 'get'>;
  storageRoot: string;
  boards: {
    get(boardId: string): unknown;
    /**
     * The local board that records this copy id (`BoardSnapshot.podCopyId`), if any. When this
     * computer's board journal is lost, it tells a board that is still here from one to bring back
     * (webview round 10, R10-4), so a restore never makes a second local board of the same copy.
     */
    withCopyId?(copyId: string): { boardId: string; ownerId?: string | null } | undefined;
  };
  /** Adds the restored board and canvas to the local library; false when it could not. */
  insert(parts: LocalBoardParts): boolean;
  /** The asset mirror's item states, as the copier projects with them. */
  stateOf(token: string): ItemState | undefined;
  /** Hosted twins of the board's pod assets (design 2.5a); any failure is an empty map. */
  hosted(assets: { asset: string; kind: 'image' | 'video' }[], signal?: AbortSignal): Promise<ReadonlyMap<string, HostedTwin & { kind: 'image' | 'video' }>>;
  /** The `src` a placeholder picture gets (the moodboard's `EXTERNAL_MEDIA_SRC`). */
  placeholderSrc: string;
  now?: () => number;
  randomId?: () => string;
}

/** Timestamps from the pod are another app's input: none before this floor or past now plus this skew. */
const EARLIEST_POD_TIME = Date.UTC(2020, 0, 1);
const POD_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/** A pod date as milliseconds, when it is a real date in the range ArtCraft could have written. */
export function podTime(value: unknown, now: number): number | undefined {
  if (!(value instanceof Date)) return undefined;
  const time = value.getTime();
  return Number.isFinite(time) && time >= EARLIEST_POD_TIME && time <= now + POD_CLOCK_SKEW_MS ? time : undefined;
}

export function readFailure(error: Pick<MediaStoreError, 'kind'>): PodReadFailure {
  return error.kind === 'offline' ? 'offline' : error.kind === 'forbidden' ? 'forbidden' : 'failed';
}

function rowState(row: BoardRecord | undefined, deps: Pick<BoardRestoreDeps, 'account' | 'boards'>): Pick<PodBoardRow, 'state' | 'boardId'> {
  if (!row) return { state: 'can-restore' };
  if (row.state === 'deleting') return { state: 'deleting' };
  if (deps.account.ownerId !== null && row.ownerId !== deps.account.ownerId) return { state: 'other-account' };
  if (deps.boards.get(row.boardId) !== undefined) return { state: 'here', boardId: row.boardId };
  return { state: 'can-restore' };
}

/** Whether the listed copy is another than the record names (before or after the listing), or already in conflict. */
function changedOnPod(row: BoardRecord, before: BoardRecord | undefined, listed: ProjectVersion): boolean {
  if (row.state !== 'active') return false;
  if (row.lastError === 'conflict' || row.conflictVersion) return true;
  // A write of this computer's own is under way or was cut short: the copier settles it first.
  if (row.writing !== undefined || before?.writing !== undefined || !row.version) return false;
  return ![row, before].some((r) => r?.version && sameProjectVersion(r.version, listed));
}

/**
 * Lists the ArtCraft boards on the pod with one `store.list()`. Other documents, pending and damaged
 * ones are counted and never opened; the JSON is not read.
 */
export async function listPodBoards(
  deps: Pick<BoardRestoreDeps, 'account' | 'journal' | 'store' | 'storageRoot' | 'boards' | 'now'>,
  signal?: AbortSignal,
): Promise<PodBoardList> {
  // Without the journal every board reads as one to bring back; bringing it back reads it again.
  const recorded = () => deps.journal.list(deps.account.webId, deps.storageRoot).catch((): BoardRecord[] => []);
  // Read on both sides of the listing: the copier may save a board meanwhile, and its own write must
  // not read as a change made elsewhere.
  const earlier = await recorded();
  const listed = await deps.store.list(signal);
  if (!listed.ok) return { ok: false, reason: readFailure(listed.error) };
  const rows = await recorded();
  let notBoards = 0;
  let pending = 0;
  let unreadable = 0;
  const boards: PodBoardRow[] = [];
  const now = (deps.now ?? Date.now)();
  for (const item of listed.value) {
    if (item.state === 'pending') pending++;
    else if (item.state === 'damaged') unreadable++;
    // 3D scenes share the folder and have their own list (`listPodScenes`).
    else if (item.description.schemaVersion === SCENE_POD_FORMAT) continue;
    else if (item.description.schemaVersion !== BOARD_POD_FORMAT) notBoards++;
    else {
      const row = rows.find((r) => r.descriptionUrl === item.descriptionUrl);
      const modified = podTime(item.description.dateModified, now);
      boards.push({
        handle: mintHandle(item.key, item.descriptionUrl),
        name: (item.description.name ?? '').slice(0, 200),
        ...(modified !== undefined ? { savedAt: new Date(modified) } : {}),
        media: item.description.hasPart?.length ?? 0,
        ...rowState(row, deps),
        ...(row && changedOnPod(row, earlier.find((r) => r.copyId === row.copyId), item.version) ? { changed: true } : {}),
      });
    }
  }
  boards.sort((a, b) => (b.savedAt?.getTime() ?? -Infinity) - (a.savedAt?.getTime() ?? -Infinity));
  return { ok: true, rows: boards.slice(0, MAX_LISTED_BOARDS), notBoards, pending, unreadable, more: Math.max(0, boards.length - MAX_LISTED_BOARDS) };
}

export type RestoreFailure =
  /** The signal was aborted before the point of no return (the journal write): nothing changed. */
  | 'cancelled'
  | 'no-account'
  | 'gone'
  | 'pending'
  /** The board changed on the pod between two reads of this restore. */
  | 'changed'
  | 'format'
  | 'invalid'
  | 'mismatch'
  | 'no-copy-id'
  | 'deleting'
  | 'other-account'
  | 'journal'
  | 'local'
  | PodReadFailure;

export type RestoreResult =
  | {
      ok: true;
      outcome: 'restored';
      boardId: string;
      name: string;
      report: RestoreReport;
      /** True when the copier will update the pod copy once (the restored board does not project to it exactly). */
      rewrite: boolean;
    }
  | { ok: true; outcome: 'here'; boardId: string; name: string }
  | { ok: false; reason: RestoreFailure };

export function getFailure(error: Pick<MediaStoreError, 'kind' | 'reason'>): RestoreFailure {
  if (error.kind === 'not-found') return 'gone';
  if (error.reason === 'description-pending') return 'pending';
  if (error.kind === 'offline' || error.kind === 'forbidden') return error.kind;
  if (['description-invalid', 'invalid-input', 'type-mismatch', 'payload-too-large', 'bytes-too-large', 'no-validator', 'not-a-document'].includes(error.reason)) return 'invalid';
  return 'failed';
}

/**
 * Brings one listed board back to this computer: get, validate, resolve the copy id, lock, get
 * again, check the journal, look up hosted twins, build, project, journal, insert. Nothing on the pod
 * is changed. Every failure leaves the local library as it was.
 *
 * `signal` is honoured up to the point of no return, the journal write (review finding 4): aborted
 * before it, the restore stops with `cancelled` and nothing has changed. Once the journal is written
 * the board is inserted whatever the signal says, and the result reports it; the caller must tell
 * the person even when the view that asked has gone.
 */
export async function restorePodBoard(deps: BoardRestoreDeps, handle: PodBoardHandle, signal?: AbortSignal): Promise<RestoreResult> {
  const where = handles.get(handle);
  if (!where) throw new TypeError('not a listed pod board');
  const cancelled = { ok: false, reason: 'cancelled' } as const;
  const stopped = () => signal?.aborted === true;
  if (stopped()) return cancelled;
  const ownerId = deps.account.ownerId;
  if (!ownerId) return { ok: false, reason: 'no-account' };
  const { webId } = deps.account;
  const now = deps.now ?? (() => Date.now());
  const randomId = deps.randomId ?? (() => crypto.randomUUID());

  const first = await deps.store.get({ key: where.key }, signal);
  if (stopped()) return cancelled;
  if (!first.ok) return { ok: false, reason: getFailure(first.error) };
  if (first.value.descriptionUrl !== where.descriptionUrl) return { ok: false, reason: 'gone' };
  const parsed = parsePodBoardContent(first.value.content, first.value.description, deps.storageRoot);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };

  // The copy id: this computer's own row for the same description, else the JSON's, proved by the store.
  let rows: BoardRecord[];
  try {
    rows = await deps.journal.list(webId, deps.storageRoot);
  } catch {
    return stopped() ? cancelled : { ok: false, reason: 'journal' };
  }
  if (stopped()) return cancelled;
  let copyId = rows.find((r) => r.descriptionUrl === first.value.descriptionUrl)?.copyId;
  if (copyId === undefined) {
    const claimed = validatedCopyId(parsed.board);
    if (claimed === undefined) return { ok: false, reason: 'no-copy-id' };
    const proof = await deps.store.get(claimed, signal);
    if (stopped()) return cancelled;
    if (!proof.ok) return { ok: false, reason: proof.error.kind === 'offline' || proof.error.kind === 'forbidden' ? proof.error.kind : 'invalid' };
    if (proof.value.key !== where.key) return { ok: false, reason: 'invalid' };
    if (!sameProjectVersion(proof.value.version, first.value.version)) return { ok: false, reason: 'changed' };
    copyId = claimed;
  }
  const pairedCopyId = copyId;

  return withCopyLock(pairedCopyId, async (): Promise<RestoreResult> => {
    const again = await deps.store.get({ key: where.key }, signal);
    if (stopped()) return cancelled;
    if (!again.ok) return { ok: false, reason: getFailure(again.error) };
    if (!sameProjectVersion(again.value.version, first.value.version)) return { ok: false, reason: 'changed' };
    const doc: ProjectDocument = again.value;
    const name = doc.description.name ?? '';

    let row: BoardRecord | undefined;
    try {
      row = (await deps.journal.list(webId, deps.storageRoot)).find((r) => r.copyId === pairedCopyId || r.descriptionUrl === doc.descriptionUrl);
    } catch {
      return stopped() ? cancelled : { ok: false, reason: 'journal' };
    }
    if (stopped()) return cancelled;
    if (row) {
      if (row.copyId !== pairedCopyId) return { ok: false, reason: 'invalid' };
      if (row.state === 'deleting') return { ok: false, reason: 'deleting' };
      if (row.ownerId !== ownerId) return { ok: false, reason: 'other-account' };
      if (deps.boards.get(row.boardId) !== undefined) return { ok: true, outcome: 'here', boardId: row.boardId, name };
    } else {
      // No row here (the journal was lost): a board of the library that records this copy id is this
      // board, still on this computer. The copier pairs it again; nothing is brought back twice.
      const local = deps.boards.withCopyId?.(pairedCopyId);
      if (local) {
        if (local.ownerId !== ownerId) return { ok: false, reason: 'other-account' };
        return { ok: true, outcome: 'here', boardId: local.boardId, name };
      }
    }

    const twins = await deps.hosted(validatedAssets(parsed.board), signal).catch(() => new Map<string, HostedTwin & { kind: 'image' | 'video' }>());
    if (stopped()) return cancelled;
    const parts = toLocalBoard(parsed.board, {
      boardId: row?.boardId ?? randomId(),
      ownerId,
      placeholderSrc: deps.placeholderSrc,
      hosted: (asset, kind) => {
        const twin = twins.get(asset);
        return twin && twin.kind === kind ? { token: twin.token, url: twin.url } : undefined;
      },
    });

    // Rule 4: no needless rewrite. The copier's check (`writtenHash`) answers "saved" only when the
    // restored board projects to exactly what the pod holds.
    const projected = await buildPodBoardContent(parts.board as unknown as BoardSnapshot, parts.canvas as unknown as CanvasSnapshot | null, deps.stateOf, deps.storageRoot, pairedCopyId);
    if (!projected.ok) return { ok: false, reason: 'invalid' };
    const exact = sameAsPodCopy(projected, doc);
    // Rule 3: never claim authorship of what is on the pod.
    const podJsonHash = await jsonHash(JSON.stringify(doc.content));
    // The point of no return: from the journal write on, the restore completes whatever the signal says.
    if (stopped()) return cancelled;
    const ours = row?.writtenJsonHash === podJsonHash;
    const at = now();
    const fields: BoardRecordPatch = {
      descriptionUrl: doc.descriptionUrl,
      contentUrl: doc.contentUrl,
      version: { ...doc.version },
      boardName: name,
      writing: undefined,
      writingJsonHash: undefined,
      attempts: 0,
      lastError: undefined,
      nextAttemptAt: undefined,
      confirmed: undefined,
      conflictVersion: undefined,
      writtenHash: exact ? projected.hash : undefined,
      writtenJsonHash: ours ? podJsonHash : undefined,
      writtenModifiedAt: ours ? row?.writtenModifiedAt : undefined,
      updatedAt: at,
    };

    let boardId = parts.board.id;
    try {
      if (row) {
        const patched = await deps.journal.patch(webId, deps.storageRoot, row.boardId, fields);
        if (!patched || patched.copyId !== pairedCopyId || patched.state !== 'active') return { ok: false, reason: 'journal' };
      } else {
        let made: Awaited<ReturnType<BoardJournal['create']>> | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const created = podTime(doc.description.dateCreated, at);
          made = await deps.journal.create({
            ...(fields as Omit<BoardRecord, 'webId' | 'storageRoot' | 'boardId' | 'copyId' | 'ownerId' | 'state' | 'firstCopiedAt' | 'createdAt'>),
            webId,
            storageRoot: deps.storageRoot,
            boardId,
            copyId: pairedCopyId,
            ownerId,
            state: 'active',
            firstCopiedAt: created ?? at,
            attempts: 0,
            createdAt: at,
            updatedAt: at,
          });
          if ('blocked' in made || made.created) break;
          boardId = randomId();
        }
        if (!made || 'blocked' in made || !made.created) return { ok: false, reason: 'journal' };
      }
    } catch {
      return { ok: false, reason: 'journal' };
    }

    // The board records the copy it is paired with, so a lost journal can be paired again (R10-4).
    const local: LocalBoardParts = { ...parts, board: { ...parts.board, id: boardId, podCopyId: pairedCopyId } };
    let inserted = false;
    try {
      inserted = deps.insert(local);
    } catch {
      inserted = false;
    }
    // The row stays: it names a board that is not in the library, which the copier ignores (D2), and
    // the next restore reuses it.
    if (!inserted) return { ok: false, reason: 'local' };
    return { ok: true, outcome: 'restored', boardId, name, report: parts.report, rewrite: !exact };
  });
}

declare const editsBrand: unique symbol;

/**
 * The local content the person was asked about, as an opaque object: `takePodVersion` goes on only
 * while the board still is exactly that.
 */
export interface LocalBoardEdits {
  readonly [editsBrand]: true;
}

const askedAbout = new WeakMap<LocalBoardEdits, string>();

export interface TakePodVersionDeps extends Omit<BoardRestoreDeps, 'insert'> {
  /** The local board and its canvas as they are now (the live canvas for the board on screen). */
  local(boardId: string): { board: BoardSnapshot; canvas: CanvasSnapshot | null } | undefined;
  /** Puts the content over the local board of the same id, all or nothing; false when it could not. */
  replace(parts: LocalBoardParts): boolean;
}

export type TakePodVersionResult =
  | { ok: true; outcome: 'replaced'; boardId: string; name: string; report: RestoreReport }
  /** The pod copy is the one this computer last saved: there is nothing to take. */
  | { ok: true; outcome: 'here'; boardId: string; name: string }
  /** The local board holds edits that would be lost. Nothing changed; ask, then pass `edits` back. */
  | { ok: true; outcome: 'confirm'; name: string; edits: LocalBoardEdits }
  | { ok: false; reason: RestoreFailure };

/**
 * Puts the pod's version of a board over the local board it is paired with: same local id, same
 * journal row, the restore's own checks. The other answer to a conflict than "Replace pod copy".
 *
 * Local edits are never dropped silently. When the board differs from what the journal last saved,
 * the first call changes nothing and answers `confirm`; the second, with those `edits`, goes on only
 * while the board is still the one the person was asked about, and asks again otherwise.
 *
 * Order, under the copy lock:
 *  1. The journal records the pod version WITH the conflict still open, so the copier writes nothing.
 *  2. In one synchronous step the board is compared once more and replaced.
 *  3. The journal closes the conflict.
 * A crash after 1 leaves the local board as it was and the question open. A crash after 2 leaves the
 * pod's version here; the copier finds it equal to the record and closes the conflict (or, for a copy
 * it would rewrite, asks once more). A failure at 2 puts the record back.
 */
export async function takePodVersion(
  deps: TakePodVersionDeps,
  target: { handle: PodBoardHandle } | { boardId: string },
  confirmed?: LocalBoardEdits,
  signal?: AbortSignal,
): Promise<TakePodVersionResult> {
  const where = 'handle' in target ? handles.get(target.handle) : undefined;
  if ('handle' in target && !where) throw new TypeError('not a listed pod board');
  const { webId, ownerId } = deps.account;
  if (!ownerId) return { ok: false, reason: 'no-account' };
  const cancelled = { ok: false, reason: 'cancelled' } as const;
  const stopped = () => signal?.aborted === true;
  const find = async () =>
    (await deps.journal.list(webId, deps.storageRoot)).find((r) => ('boardId' in target ? r.boardId === target.boardId : r.descriptionUrl === where?.descriptionUrl));

  let found: BoardRecord | undefined;
  try {
    found = await find();
  } catch {
    return stopped() ? cancelled : { ok: false, reason: 'journal' };
  }
  if (stopped()) return cancelled;
  if (!found) return { ok: false, reason: 'changed' };
  const { copyId, boardId } = found;

  return withCopyLock(copyId, async (): Promise<TakePodVersionResult> => {
    const got = await deps.store.get(copyId, signal);
    if (stopped()) return cancelled;
    if (!got.ok) return { ok: false, reason: getFailure(got.error) };
    const doc = got.value;
    let row: BoardRecord | undefined;
    try {
      row = await deps.journal.get(webId, deps.storageRoot, boardId);
    } catch {
      return stopped() ? cancelled : { ok: false, reason: 'journal' };
    }
    if (!row || row.copyId !== copyId || (where && doc.descriptionUrl !== where.descriptionUrl)) return { ok: false, reason: 'changed' };
    if (row.state === 'deleting') return { ok: false, reason: 'deleting' };
    if (row.ownerId !== ownerId) return { ok: false, reason: 'other-account' };
    const local = deps.local(boardId);
    if (!local) return { ok: false, reason: 'changed' };
    if (local.board.ownerId !== ownerId) return { ok: false, reason: 'other-account' };
    const { name } = local.board;
    const inConflict = row.lastError === 'conflict' || row.conflictVersion !== undefined;
    if (!inConflict && row.version && sameProjectVersion(row.version, doc.version)) return { ok: true, outcome: 'here', boardId, name };
    const parsed = parsePodBoardContent(doc.content, doc.description, deps.storageRoot);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };

    const asked = contentKey(local);
    const ask = (): TakePodVersionResult => {
      const now = deps.local(boardId);
      if (!now) return { ok: false, reason: 'changed' };
      const edits = Object.freeze({}) as LocalBoardEdits;
      askedAbout.set(edits, contentKey(now));
      return { ok: true, outcome: 'confirm', name: now.board.name, edits };
    };
    const edited = () => {
      const now = deps.local(boardId);
      return !now || contentKey(now) !== asked;
    };
    const agreed = confirmed !== undefined && askedAbout.get(confirmed) === asked;
    if (!agreed) {
      const saved = await buildPodBoardContent(local.board, local.canvas, deps.stateOf, deps.storageRoot, copyId);
      if (!saved.ok || !isLastSaved(saved, row.writtenHash)) return stopped() ? cancelled : ask();
    }

    const twins = await deps.hosted(validatedAssets(parsed.board), signal).catch(() => new Map<string, HostedTwin & { kind: 'image' | 'video' }>());
    if (stopped()) return cancelled;
    const restored = toLocalBoard(parsed.board, {
      boardId,
      ownerId,
      placeholderSrc: deps.placeholderSrc,
      hosted: (asset, kind) => {
        const twin = twins.get(asset);
        return twin && twin.kind === kind ? { token: twin.token, url: twin.url } : undefined;
      },
    });
    if (!agreed && losesUnsavedMedia(local, restored, deps.stateOf)) return ask();
    const kept = keepLocalMedia(restored, local, (mediaId) => {
      const state = deps.stateOf(mediaId);
      return state?.kind === 'saved' ? savedAssetIri(state.descriptionUrl) : undefined;
    });
    const parts: LocalBoardParts = { ...kept, board: { ...kept.board, podCopyId: copyId } };
    const projected = await buildPodBoardContent(parts.board as unknown as BoardSnapshot, parts.canvas as unknown as CanvasSnapshot | null, deps.stateOf, deps.storageRoot, copyId);
    if (!projected.ok) return { ok: false, reason: 'invalid' };
    const exact = sameAsPodCopy(projected, doc);
    const podJsonHash = await jsonHash(JSON.stringify(doc.content));
    const ours = row.writtenJsonHash === podJsonHash;
    if (stopped()) return cancelled;

    const before = recordedCopy(row);
    const patch = (fields: BoardRecordPatch) => deps.journal.patch(webId, deps.storageRoot, boardId, { ...fields, updatedAt: (deps.now ?? Date.now)() });
    // Best effort: when it fails too, the record keeps the conflict open, which only asks again.
    const putBack = () => patch(before).catch(() => undefined);
    try {
      const patched = await patch({
        descriptionUrl: doc.descriptionUrl,
        contentUrl: doc.contentUrl,
        version: { ...doc.version },
        boardName: parts.board.name,
        writing: undefined,
        writingJsonHash: undefined,
        attempts: 0,
        nextAttemptAt: undefined,
        confirmed: undefined,
        lastError: 'conflict',
        conflictVersion: { ...doc.version },
        writtenHash: exact ? projected.hash : undefined,
        writtenJsonHash: ours ? podJsonHash : undefined,
        writtenModifiedAt: ours ? row.writtenModifiedAt : undefined,
      });
      if (!patched || patched.copyId !== copyId) return { ok: false, reason: 'journal' };
      if (patched.state !== 'active') {
        await putBack();
        return { ok: false, reason: 'deleting' };
      }
    } catch {
      return { ok: false, reason: 'journal' };
    }

    // One synchronous step: no edit can come between the comparison and the replacement.
    const late = edited();
    let replaced = false;
    if (!late) {
      try {
        replaced = deps.replace(parts);
      } catch {
        replaced = false;
      }
    }
    if (!replaced) {
      await putBack();
      return late ? ask() : { ok: false, reason: 'local' };
    }
    await patch({ lastError: undefined, conflictVersion: undefined }).catch(() => undefined);
    return { ok: true, outcome: 'replaced', boardId, name: parts.board.name, report: parts.report };
  });
}

/** Whether a picture or video that is only on this computer's board (never saved to the pod) is not on the pod's version. */
function losesUnsavedMedia(
  local: { board: BoardSnapshot; canvas: CanvasSnapshot | null },
  pod: LocalBoardParts,
  stateOf: (token: string) => ItemState | undefined,
): boolean {
  const unsaved = (entry: object) => {
    const { kind, mediaId, podRef } = entry as { kind?: unknown; mediaId?: unknown; podRef?: unknown };
    if (kind !== 'image' && kind !== 'video') return false;
    return typeof mediaId === 'string' ? stateOf(mediaId)?.kind !== 'saved' : podRef === undefined;
  };
  const missing = (here: Readonly<Record<string, object>>, there: Readonly<Record<string, object>>) => Object.entries(here).some(([id, entry]) => !Object.hasOwn(there, id) && unsaved(entry));
  return missing(local.board.items, pod.board.items) || missing(local.canvas?.nodes ?? {}, pod.canvas?.nodes ?? {});
}

/** What of a record `takePodVersion` changes, as it was, to put it back. */
function recordedCopy(row: BoardRecord): BoardRecordPatch {
  const { descriptionUrl, contentUrl, version, boardName, writing, writingJsonHash, attempts, nextAttemptAt, confirmed, lastError, conflictVersion, writtenHash, writtenJsonHash, writtenModifiedAt } = row;
  return { descriptionUrl, contentUrl, version, boardName, writing, writingJsonHash, attempts, nextAttemptAt, confirmed, lastError, conflictVersion, writtenHash, writtenJsonHash, writtenModifiedAt };
}

/** Everything the person can edit on a board, to notice any change of it. The view is no edit. */
function contentKey({ board, canvas }: { board: BoardSnapshot; canvas: CanvasSnapshot | null }): string {
  // An empty canvas and none at all are the same: a board has one once it has been on screen.
  return JSON.stringify([
    board.name, board.itemOrder, board.items, board.sections,
    canvas !== null && Object.keys(canvas.nodes).length > 0 && [canvas.nodes, canvas.rootOrder, canvas.gridSpacing, canvas.snapEnabled],
  ]);
}

/**
 * Restore design 2.5a: the hosted twins of pod assets, from this computer's asset journal and the
 * hosted library's own answer. A twin counts only when the hosted library lists the token with a
 * CDN URL and a media type of the item's kind. Nothing from the pod is sent to the hosted side.
 */
export async function lookupHostedTwins(
  source: { records: readonly JournalRecord[]; account: MirrorAccount; client: Pick<HostedClient, 'getMediaFiles'> },
  assets: { asset: string; kind: 'image' | 'video' }[],
  signal?: AbortSignal,
  chunk = 50,
): Promise<Map<string, HostedTwin & { kind: 'image' | 'video' }>> {
  const pairs = pairedHostedTokens(source.records, source.account);
  const wanted = new Map<string, { asset: string; kind: 'image' | 'video' }[]>();
  for (const entry of assets) {
    const token = pairs.get(entry.asset);
    if (token !== undefined) wanted.set(token, [...(wanted.get(token) ?? []), entry]);
  }
  const out = new Map<string, HostedTwin & { kind: 'image' | 'video' }>();
  const tokens = [...wanted.keys()];
  for (let at = 0; at < tokens.length; at += chunk) {
    const part = tokens.slice(at, at + chunk);
    const answer = await source.client.getMediaFiles(part, signal).catch(() => ({ ok: false as const }));
    if (!answer.ok) continue;
    for (const file of answer.value) {
      const entries = part.includes(file.token) ? wanted.get(file.token) : undefined;
      const url = file.media_links?.cdn_url;
      if (!entries || typeof url !== 'string' || url === '') continue;
      const kind = classify(file);
      if (!kind.copy || (kind.expects !== 'image' && kind.expects !== 'video')) continue;
      for (const entry of entries) if (entry.kind === kind.expects) out.set(entry.asset, { token: file.token, url, kind: entry.kind });
    }
  }
  return out;
}
