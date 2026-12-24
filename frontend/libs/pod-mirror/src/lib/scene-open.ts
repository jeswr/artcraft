// AUTHORED-BY Claude Opus 5.6
import type { ProjectDocumentStore } from '@jeswr/pod-media-store/documents';
import { getFailure, podTime, type PodReadFailure, readFailure } from './board-restore.js';
import { readPodScene, SCENE_POD_FORMAT, sceneMediaTokens, sceneName } from './scene-content.js';

/**
 * "Open from my pod" in the 3D Stage: lists the scenes on the pod and reads one for the scene
 * loader. Only the store's `list` and `get` are used; nothing here writes.
 */

/** At most this many scenes are offered; the rest are counted. */
export const MAX_LISTED_SCENES = 200;

declare const handleBrand: unique symbol;

/** One listed scene, as an opaque object: only `openPodScene` can read where it is. */
export interface PodSceneHandle {
  readonly [handleBrand]: true;
}

const keys = new WeakMap<PodSceneHandle, string>();

export interface PodSceneRow {
  handle: PodSceneHandle;
  /** Plain text, never markup. */
  name: string;
  savedAt?: Date;
}

export type PodSceneList =
  | {
      ok: true;
      rows: PodSceneRow[];
      /** Documents still being written; their kind cannot be told yet. */
      pending: number;
      /** Documents that could not be read; their kind cannot be told. */
      unreadable: number;
      more: number;
    }
  | { ok: false; reason: PodReadFailure };

export async function listPodScenes(store: Pick<ProjectDocumentStore, 'list'>, signal?: AbortSignal, now = Date.now()): Promise<PodSceneList> {
  const listed = await store.list(signal);
  if (!listed.ok) return { ok: false, reason: readFailure(listed.error) };
  const rows: PodSceneRow[] = [];
  let pending = 0;
  let unreadable = 0;
  for (const item of listed.value) {
    if (item.state === 'pending') pending++;
    else if (item.state === 'damaged') unreadable++;
    else if (item.description.schemaVersion === SCENE_POD_FORMAT) {
      const handle = Object.freeze({}) as PodSceneHandle;
      keys.set(handle, item.key);
      const saved = podTime(item.description.dateModified, now);
      rows.push({ handle, name: sceneName(item.description.name), ...(saved !== undefined ? { savedAt: new Date(saved) } : {}) });
    }
  }
  rows.sort((a, b) => (b.savedAt?.getTime() ?? -Infinity) - (a.savedAt?.getTime() ?? -Infinity));
  return { ok: true, rows: rows.slice(0, MAX_LISTED_SCENES), pending, unreadable, more: Math.max(0, rows.length - MAX_LISTED_SCENES) };
}

export type OpenSceneFailure = 'gone' | 'pending' | 'invalid' | PodReadFailure;

export type OpenedPodScene =
  | {
      ok: true;
      name: string;
      /** A checked scene, ready for the scene loader. */
      json: string;
      /** The ArtCraft ids of the media it needs. */
      tokens: string[];
      leftOut: { elsewhere: number; invalid: number };
    }
  | { ok: false; reason: OpenSceneFailure };

export async function openPodScene(store: Pick<ProjectDocumentStore, 'get'>, handle: PodSceneHandle, signal?: AbortSignal): Promise<OpenedPodScene> {
  const key = keys.get(handle);
  if (key === undefined) throw new TypeError('not a listed pod scene');
  const got = await store.get({ key }, signal);
  if (!got.ok) {
    const reason = getFailure(got.error);
    return { ok: false, reason: reason === 'gone' || reason === 'pending' || reason === 'invalid' || reason === 'offline' || reason === 'forbidden' ? reason : 'failed' };
  }
  const read = got.value.description.schemaVersion === SCENE_POD_FORMAT ? readPodScene(got.value.content) : null;
  if (!read) return { ok: false, reason: 'invalid' };
  return { ok: true, name: read.name, json: JSON.stringify(read.scene), tokens: sceneMediaTokens(read.scene), leftOut: read.leftOut };
}
