import {
  type Current,
  type DeleteJournal,
  type ExposureCheck,
  type MediaStore,
  type MediaStoreOptions,
  openMediaStore,
  type SerializedDescription,
} from '@jeswr/pod-media-store';
import {
  type AssetDescription,
  CLASSES,
  documentUrl,
  parseAssetDocumentTtl,
  serializeAssetDocument,
} from '@jeswr/solid-creative-assets';
import { protectCopies } from './copy-versions.js';
import { DEFAULT_MAX_BYTES } from './limits.js';
import type { AssetInput } from './mapping.js';
import type { PodStorePort } from './mirror.js';

/**
 * The creative-assets model plugged into `@jeswr/pod-media-store`: its description parser and
 * builder. All RDF is built and read by `@jeswr/solid-creative-assets`; nothing here touches a
 * triple or a Turtle string.
 */
export type AssetStoreOptions = Pick<
  MediaStoreOptions<AssetDescription, AssetInput>,
  'classes' | 'defaultContainerName' | 'parse' | 'build' | 'locate'
>;

export const LIBRARY_CONTAINER_NAME = 'creative-assets';

export function creativeAssetStoreOptions(): AssetStoreOptions {
  return {
    classes: [CLASSES.image, CLASSES.video, CLASSES.model3d, CLASSES.audio],
    defaultContainerName: LIBRARY_CONTAINER_NAME,
    async parse(url, body, contentType) {
      try {
        return await parseAssetDocumentTtl(url, body, contentType);
      } catch {
        return undefined;
      }
    },
    async build(url, binaryUrl, input, context) {
      const asset = {
        contentUrl: binaryUrl,
        encodingFormat: context.contentType,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.dateCreated !== undefined ? { dateCreated: input.dateCreated } : {}),
        ...((input.kind === 'video' || input.kind === 'audio') && input.duration !== undefined ? { duration: input.duration } : {}),
      };
      const description = {
        kind: input.kind,
        asset,
        ...(context.thumbnailUrl !== undefined
          ? {
              thumbnail: {
                contentUrl: context.thumbnailUrl,
                ...(input.thumbnailEncodingFormat !== undefined ? { encodingFormat: input.thumbnailEncodingFormat } : {}),
              },
            }
          : {}),
        ...(input.generation !== undefined ? { generation: input.generation } : {}),
      } as AssetDescription;
      return { body: await serializeAssetDocument(documentUrl(url), description), contentType: 'text/turtle' };
    },
    locate: (value) => ({ binaryUrl: value.asset.contentUrl, thumbnailUrl: value.thumbnail?.contentUrl }),
  };
}

/**
 * What a thumbnail edit found. Set when the description could not be edited: `refused` (the editor
 * said it cannot be changed safely), `unchanged` (the editor answered "nothing to change", which a
 * new thumbnail address can never be: the document is not one of ours) or `error` (it threw).
 * Each is final for the item: asking the same editor again answers the same.
 */
export interface ThumbnailEditOutcome {
  problem?: 'refused' | 'unchanged' | 'error';
}

/**
 * A check of whether a thumbnail could be linked to the description as stored, for `update`: it
 * asks the editor with a stand-in thumbnail address and never returns a body, so nothing is written.
 * The kind of problem, if any, is recorded on `outcome`.
 */
export function thumbnailDryRun(edit: EditDescription, outcome: ThumbnailEditOutcome): (current: Current) => Promise<undefined> {
  return async (current) => {
    delete outcome.problem;
    try {
      const body = await edit(current.url, current.body, current.contentType, { thumbnail: { contentUrl: new URL(`${current.url}-thumb`).href } });
      if (body === undefined) outcome.problem = 'unchanged';
    } catch (error) {
      outcome.problem = (error as { name?: unknown } | null)?.name === 'AssetEditRefusedError' ? 'refused' : 'error';
    }
    return undefined;
  };
}

/**
 * The edit `attachThumbnail` needs: the same description with its thumbnail linked, by the
 * preserving `edit`, so statements other apps wrote are kept. On any problem it records the kind on
 * `outcome` and throws, so the store reports the failure (and the thumbnail it had already stored)
 * instead of calling an unlinked thumbnail attached. A refusal is recognised by the error's name,
 * so this library needs no import of the model's error class.
 */
export function thumbnailMutation(
  edit: EditDescription,
  encodingFormat: string | undefined,
  outcome: ThumbnailEditOutcome,
): (current: Current, thumbnailUrl: string) => Promise<SerializedDescription | undefined> {
  return async (current, thumbnailUrl) => {
    delete outcome.problem;
    let body: string | undefined;
    try {
      body = await edit(current.url, current.body, current.contentType, {
        thumbnail: { contentUrl: thumbnailUrl, ...(encodingFormat !== undefined ? { encodingFormat } : {}) },
      });
    } catch (error) {
      outcome.problem = (error as { name?: unknown } | null)?.name === 'AssetEditRefusedError' ? 'refused' : 'error';
      throw error;
    }
    if (body === undefined) {
      outcome.problem = 'unchanged';
      throw new Error('thumbnail edit unchanged');
    }
    return { body, contentType: 'text/turtle' };
  };
}

/**
 * A preserving edit of a stored description, with the signature of the model package's
 * `editAssetDocument`: it applies `patch` to the document in place and returns the new Turtle with
 * every other statement untouched, or `undefined` when the document is not one of ours or the
 * patch changes nothing. The mirror never rebuilds a description from hosted data alone, so
 * without one it cannot update a description at all.
 */
export type EditDescription = (
  url: string,
  body: string,
  contentType: string,
  patch: { name?: string | null; thumbnail?: { contentUrl: string; encodingFormat?: string } | null },
) => Promise<string | undefined>;

/**
 * What a name edit found, for the caller to tell a done edit from one that must be reported.
 * `unparseable`: not an asset description. `unconfirmed`: the editor answered "nothing to change"
 * but the description does not carry the target name. `refused` / `error`: the editor threw.
 * Unset: the edit was written, or the description already carries the target name.
 */
export interface NameEditOutcome {
  problem?: 'unparseable' | 'unconfirmed' | 'refused' | 'error';
}

/**
 * The edit `PodStorePort.update` needs for a changed name. The description is parsed first: a
 * document the model does not read is a failure, and the parsed name is what an editor's
 * `undefined` answer is checked against (it is "already matches" only when the name really is the
 * target; otherwise it is the editor's "not one of ours", which must not be called done). A throw
 * from the editor is recorded and never escapes `mutate`; the editor refusing (recognised by its
 * error's name, so this library needs no import of the model's error class) is told apart from
 * any other throw.
 */
export function nameMutation(
  edit: EditDescription,
  name: string | null,
  outcome: NameEditOutcome,
): (current: Current) => Promise<SerializedDescription | undefined> {
  return async (current) => {
    delete outcome.problem;
    const parsed = await parseAssetDocumentTtl(current.url, current.body, current.contentType).catch(() => undefined);
    if (!parsed) {
      outcome.problem = 'unparseable';
      return undefined;
    }
    let body: string | undefined;
    try {
      body = await edit(current.url, current.body, current.contentType, { name });
    } catch (error) {
      outcome.problem = (error as { name?: unknown } | null)?.name === 'AssetEditRefusedError' ? 'refused' : 'error';
      return undefined;
    }
    if (body !== undefined) return { body, contentType: 'text/turtle' };
    if ((parsed.asset.name ?? '') !== (name ?? '')) outcome.problem = 'unconfirmed';
    return undefined;
  };
}

export type CreativeAssetStore = MediaStore<AssetDescription, AssetInput>;

export interface OpenCreativeAssetStoreDeps {
  storage: MediaStoreOptions<AssetDescription, AssetInput>['storage'];
  features: MediaStoreOptions<AssetDescription, AssetInput>['features'];
  typeIndex: MediaStoreOptions<AssetDescription, AssetInput>['typeIndex'];
  exposure: ExposureCheck;
  /** The durable delete journal for this WebID and storage (`MirrorJournal.deletesFor`). */
  journal: DeleteJournal;
  /** Asked per container when the exposure probe cannot tell; true only for a confirmed one. */
  allowUnknownExposureFor?: (containerUrl: string) => boolean;
  signal?: AbortSignal;
}

/**
 * Opens the library store with the creative-assets model, the durable delete journal and an
 * exposure probe. Writes fail closed unless the probe says `private`.
 */
export function openCreativeAssetStore(deps: OpenCreativeAssetStoreDeps) {
  return openMediaStore<AssetDescription, AssetInput>({
    ...creativeAssetStoreOptions(),
    maxBytes: DEFAULT_MAX_BYTES,
    storage: protectCopies(deps.storage, deps.journal),
    features: deps.features,
    typeIndex: deps.typeIndex,
    exposure: deps.exposure,
    journal: deps.journal,
    ...(deps.allowUnknownExposureFor ? { allowUnknownExposureFor: deps.allowUnknownExposureFor } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
}

/**
 * The mirror's view of an opened store. The exposure target is the library once it exists, and
 * the storage root before that (the store probes the root then).
 */
export function asPodStorePort(store: CreativeAssetStore, storageRoot: string): PodStorePort {
  return {
    put: (input) => store.put(input),
    attachThumbnail: (url, input) => store.attachThumbnail(url, input),
    update: (url, mutate, options) => store.update(url, mutate, options),
    remove: (url, signal) => store.remove(url, signal),
    withdrawPending: (url, signal) => store.withdrawPending(url, signal),
    probeLibrary: async (signal) => {
      const listed = await store.list({ limit: 1, ...(signal ? { signal } : {}) });
      if (listed.ok) return 'ok';
      return listed.error.kind === 'not-found' ? 'missing' : 'unknown';
    },
    get: (url, signal) => store.get(url, signal),
    resumePending: (options) => store.resumePending(options),
    ensureLibrary: (signal) => store.ensureLibrary(signal ? { signal } : {}),
    exposureTarget: () => store.library ?? storageRoot,
  };
}
