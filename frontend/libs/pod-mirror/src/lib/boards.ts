// AUTHORED-BY Claude Opus 5.5
import { documentUrl, FRAGMENTS } from '@jeswr/solid-creative-assets';
import type { PodMediaRef } from './board-content.js';
import { readPodMediaRef } from './board-pod-ref.js';
import type { ItemState } from './types.js';

/**
 * Design phase 3, first step: what a mood board's pod copy may say about its items. Pure: it reads
 * the mirror's per-token states (which pair a hosted token with its pod description) and never
 * touches the pod, the hosted side or RDF. See /mnt/project-files/artcraft/phase3-boards-design.md.
 *
 * The rule it keeps: a board's pod copy names an item only by the pod address of a copy the mirror
 * has SAVED. Every other item is listed by its board item id (pending, or not copied with a reason),
 * never by a hosted URL or token, so nothing hosted reaches the pod through a board.
 */

/** The parts of a board item the plan reads. The moodboard's `BoardItem` satisfies it. */
export interface BoardItemRef {
  id: string;
  kind: string;
  /** The hosted media token of an image or video item; absent or null for a local-only item. */
  mediaId?: string | null;
  /**
   * The pod reference a board restored from the pod keeps for this picture or video (design
   * phase 3, restore). Read with `readPodMediaRef`; anything else is ignored.
   */
  podRef?: unknown;
}

/** Why a board item is not (and, as things stand, will not be) referenced by the pod copy. */
export type BoardItemNotCopied =
  /** Text, link and colour items are part of the board itself, not library assets. */
  | 'not-media'
  /**
   * An image or video with no hosted token: its upload to ArtCraft has not finished yet or failed.
   * The mirror never sees it until it has one.
   */
  | 'not-uploaded'
  /** The mirror skipped the item on purpose (`ItemState` `skipped`, except `hosted-deleted`). */
  | 'skipped'
  /**
   * The hosted item was deleted from ArtCraft: its pod copy is being or could not be removed
   * (`removing`, `remove-failed`), or it was gone before the mirror copied it (`skipped`
   * `hosted-deleted`).
   */
  | 'deleted'
  /**
   * The mirror's record says saved, but the recorded pod address is not a usable document URL. It
   * does not change by waiting, and the pod copy never names it.
   */
  | 'unusable-record';

export interface BoardPodPlan {
  /** Pod IRIs (`<description>#it`) of the saved copies, in board order, each once. */
  members: string[];
  /** Board item ids of media the mirror is copying or will copy (including ones that wait for a retry). */
  pending: string[];
  /** Board item ids of media whose copy failed and waits for the person (a retry can help). */
  failed: string[];
  /**
   * Board item ids of media this computer's mirror record knows nothing about. The cause is not
   * known: the item may be older than the connect point, newer than the live walk has reached, or
   * belong to another ArtCraft account or host (the board library is per computer, the record per
   * account). Nothing here says it will ever be copied.
   */
  notQueued: string[];
  notCopied: { id: string; reason: BoardItemNotCopied }[];
  /**
   * Restored items that were never on the pod (`podRef` is a status) and have no hosted token: their
   * status is written back verbatim, so a restore followed by a copy changes nothing on the pod.
   */
  carried: { id: string; ref: Exclude<PodMediaRef, { asset: string }> }[];
  /**
   * Restored placeholders: item ids with no hosted token whose `podRef` names a pod asset. Also in
   * `members` and `mediaSaved` (rule 1 of the restore design: a reference read from the pod is
   * never downgraded, whatever the mirror says, with or without a token).
   */
  fromPod: string[];
  /**
   * How many image and video items the board holds. `planBoardPodCopy` counts every item it is
   * given (an item placed twice counts twice); `partitionBoardMedia`, which the board line and the
   * copier use, counts each distinct picture or video once over the grid and the canvas.
   */
  mediaTotal: number;
  /** How many of those are saved to the pod, counted the same way as `mediaTotal`. */
  mediaSaved: number;
}

const MEDIA_KINDS = new Set(['image', 'video']);

/**
 * The pod IRI of a saved item's asset node: the description document with the `#it` fragment the
 * creative-assets model always uses. Undefined when the recorded address is not a usable document
 * URL, so the item is treated as not saved rather than written with a doubtful reference.
 */
export function savedAssetIri(descriptionUrl: string): string | undefined {
  try {
    return `${documentUrl(descriptionUrl)}#${FRAGMENTS.asset}`;
  } catch {
    return undefined;
  }
}

/**
 * Sorts a board's items by what a pod copy of the board may say about them. `stateOf` is the
 * mirror's `stateOf` (hosted token to item state).
 */
export function planBoardPodCopy(
  items: Iterable<BoardItemRef>,
  stateOf: (token: string) => ItemState | undefined,
): BoardPodPlan {
  const plan: BoardPodPlan = { members: [], pending: [], failed: [], notQueued: [], notCopied: [], carried: [], fromPod: [], mediaTotal: 0, mediaSaved: 0 };
  const seen = new Set<string>();
  const member = (iri: string) => {
    plan.mediaSaved++;
    if (!seen.has(iri)) {
      seen.add(iri);
      plan.members.push(iri);
    }
  };
  for (const item of items) {
    if (!MEDIA_KINDS.has(item.kind)) {
      plan.notCopied.push({ id: item.id, reason: 'not-media' });
      continue;
    }
    plan.mediaTotal++;
    const token = typeof item.mediaId === 'string' && item.mediaId !== '' ? item.mediaId : undefined;
    const state = token === undefined ? undefined : stateOf(token);
    // The mirror's own saved copy wins.
    const savedIri = state?.kind === 'saved' ? savedAssetIri(state.descriptionUrl) : undefined;
    if (savedIri !== undefined) {
      member(savedIri);
      continue;
    }
    // Rule 1 (restore): a pod asset read back from the pod stays a member whatever the mirror says.
    const podRef = readPodMediaRef(item.podRef);
    if (podRef && 'asset' in podRef) {
      member(podRef.asset);
      if (token === undefined) plan.fromPod.push(item.id);
      continue;
    }
    if (token === undefined) {
      if (podRef) plan.carried.push({ id: item.id, ref: podRef });
      else plan.notCopied.push({ id: item.id, reason: 'not-uploaded' });
      continue;
    }
    switch (state?.kind) {
      case undefined:
        plan.notQueued.push(item.id);
        break;
      case 'saved':
        plan.notCopied.push({ id: item.id, reason: 'unusable-record' });
        break;
      case 'pending':
        plan.pending.push(item.id);
        break;
      case 'failed':
        plan.failed.push(item.id);
        break;
      case 'skipped':
        plan.notCopied.push({ id: item.id, reason: state.reason === 'hosted-deleted' ? 'deleted' : 'skipped' });
        break;
      case 'removing':
      case 'remove-failed':
        plan.notCopied.push({ id: item.id, reason: 'deleted' });
        break;
    }
  }
  return plan;
}

/**
 * The names of the boards on this computer that show the pod item at `descriptionUrl`, on the grid or
 * the canvas: by the reference a restored picture keeps, or because it is the copy of the ArtCraft
 * item on the board. Asked before the person deletes that item from the pod.
 */
export function boardsShowing(
  source: {
    list(): Iterable<{ id: string; name: string; items: Readonly<Record<string, BoardItemRef>> }>;
    canvasFor(boardId: string): { nodes: Readonly<Record<string, BoardItemRef>> } | null;
  },
  stateOf: (token: string) => ItemState | undefined,
  descriptionUrl: string,
): string[] {
  const iri = savedAssetIri(descriptionUrl);
  if (iri === undefined) return [];
  const names: string[] = [];
  for (const board of source.list()) {
    const entries = [...Object.values(board.items), ...Object.values(source.canvasFor(board.id)?.nodes ?? {})].filter((entry) => MEDIA_KINDS.has(entry?.kind));
    if (planBoardPodCopy(entries, stateOf).members.includes(iri)) names.push(board.name);
  }
  return names;
}
