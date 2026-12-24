import type { ListPage, MediaItem, MediaStoreErrorKind, Result } from '@jeswr/pod-media-store';
import type { AssetDescription } from '@jeswr/solid-creative-assets';
import { mintPodMediaAddress } from './address.js';
import { createPodFolderBrowser, type ReadOnlyFolderListing } from './folders.js';
import { mintPodAssetRef, podAssetDescriptionUrl } from './ref.js';
import type { PodAsset, PodLibrarySource, PodModelForm, PodSourceErrorKind, PodSourceResult } from './types.js';

/** Items per request. The store reads one description document per item, so this is also the cost. */
export const PAGE_SIZE = 50;

/** Pod text is untrusted: bound what reaches the DOM. */
export const MAX_NAME_LENGTH = 200;
export const MAX_TEXT_LENGTH = 2000;

/**
 * The part of an opened `@jeswr/pod-media-store` store this view uses: `list` and `get`. The
 * store's write methods are not in this type, so nothing built on it can write to the pod.
 */
export interface ReadOnlyAssetStore {
  /** The library container the store resolved, or null before it found one. Needed for folders only. */
  readonly library?: string | null;
  list(options?: { cursor?: string; limit?: number; signal?: AbortSignal }): Promise<Result<ListPage<AssetDescription>>>;
  get(descriptionUrl: string, signal?: AbortSignal): Promise<Result<MediaItem<AssetDescription>>>;
}

/**
 * Turns an opened store into the gallery's source. Nothing is read from the pod here beyond what
 * the store parsed (the SDK's asset model builds the values; no RDF is touched), and no URL is
 * made up: the content and thumbnail addresses are the ones the store returns.
 *
 * With `listing` (the storage client's container listings) the source also offers the library's
 * year and month folders (`folders`, `listFolder`); see `createPodFolderBrowser`.
 */
export function createPodLibrarySource(store: ReadOnlyAssetStore, listing?: ReadOnlyFolderListing): PodLibrarySource {
  const browser = listing
    ? createPodFolderBrowser(
        {
          get library() {
            return store.library ?? null;
          },
          get: (url, signal) => store.get(url, signal),
        },
        listing,
        toPodAsset,
      )
    : null;
  return {
    ...(browser
      ? {
          folders: (parent, signal) => browser.folders(parent, signal),
          listFolder: (folder, { cursor, limit, signal }) => browser.listFolder(folder, { cursor: cursor ?? null, limit: limit ?? PAGE_SIZE, ...(signal ? { signal } : {}) }),
        }
      : {}),
    async list({ cursor, limit, signal }) {
      const page = await store.list({
        ...(cursor ? { cursor } : {}),
        limit: limit ?? PAGE_SIZE,
        ...(signal ? { signal } : {}),
      });
      if (!page.ok) return failure(page.error.kind);
      const { items, next, skipped } = page.value;
      return {
        ok: true,
        value: {
          items: items.map(toPodAsset),
          next,
          unreadable: skipped.unparseable + skipped.outOfScope,
        },
      };
    },
    async get(ref, signal) {
      const found = await store.get(podAssetDescriptionUrl(ref), signal);
      return found.ok ? { ok: true, value: toPodAsset(found.value) } : failure(found.error.kind);
    },
  };
}

export function toPodAsset(item: MediaItem<AssetDescription>): PodAsset {
  const { value } = item;
  const asset = value.asset;
  const created = asset.dateCreated ?? item.modified;
  return {
    ref: mintPodAssetRef(item.descriptionUrl),
    kind: value.kind,
    name: clip(asset.name, MAX_NAME_LENGTH),
    description: clip(asset.description, MAX_TEXT_LENGTH),
    prompt: clip(value.generation?.prompt, MAX_TEXT_LENGTH),
    createdAt: created && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
    declaredType: clip(asset.encodingFormat, 100),
    modelForm: value.kind === 'model3d' ? modelFormOf(asset.encodingFormat, item.binaryUrl) : null,
    content: mintPodMediaAddress(item.binaryUrl),
    thumbnail: item.thumbnailUrl ? mintPodMediaAddress(item.thumbnailUrl) : null,
  };
}

const MESH_EXTENSIONS = new Set(['glb', 'gltf', 'fbx', 'obj', 'pmx', 'pmd']);
// PLY is a general mesh and point-cloud format, so a `.ply` name says nothing either way.
const SPLAT_EXTENSIONS = new Set(['splat', 'spz']);
const MESH_TYPES = new Set(['model/gltf-binary', 'model/gltf+json', 'model/obj', 'model/vnd.fbx', 'application/x-fbx', 'application/fbx']);

/**
 * Mesh or splat from what the description says: its declared type first (a `model/*` glTF or OBJ
 * type, or a type naming a Gaussian splat such as `application/x-gaussian-splat`), then the
 * extension of the file's name (the mirror stores SPZ splats as `application/octet-stream`, told
 * apart only by that extension; a `.ply` file may be a mesh, a point cloud or a splat, so it gives
 * no answer). The file itself is never read. Both steps are a best guess for display only: glTF
 * can also carry a splat (`KHR_gaussian_splatting`).
 */
export function modelFormOf(declared: string | undefined, fileUrl: string): PodModelForm | null {
  const type = declared?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (MESH_TYPES.has(type)) return 'mesh';
  if (type.includes('splat')) return 'splat';
  const extension = extensionOf(fileUrl);
  if (extension && MESH_EXTENSIONS.has(extension)) return 'mesh';
  if (extension && SPLAT_EXTENSIONS.has(extension)) return 'splat';
  return null;
}

/** The extension of the file a URL names, lower case and without the dot. */
export function extensionOf(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : null;
}

/** Bidirectional controls can reorder the text around them; pod text is shown in reading order. */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

function clip(text: string | undefined, max: number): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.replace(BIDI_CONTROLS, '').trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

function failure(kind: MediaStoreErrorKind): PodSourceResult<never> {
  return { ok: false, error: errorKindOf(kind) };
}

function errorKindOf(kind: MediaStoreErrorKind): PodSourceErrorKind {
  if (kind === 'offline' || kind === 'forbidden' || kind === 'not-found') return kind;
  return 'failed';
}
