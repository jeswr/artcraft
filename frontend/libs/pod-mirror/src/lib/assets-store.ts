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
    classes: [CLASSES.image, CLASSES.video, CLASSES.model3d],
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
        ...(input.kind === 'video' && input.duration !== undefined ? { duration: input.duration } : {}),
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

/** The edit `attachThumbnail` needs: the same description with its thumbnail linked. */
export function thumbnailMutation(
  encodingFormat?: string,
): (current: Current, thumbnailUrl: string) => Promise<SerializedDescription | undefined> {
  return async (current, thumbnailUrl) => {
    const parsed = await parseAssetDocumentTtl(current.url, current.body, current.contentType);
    if (!parsed) return undefined;
    const next: AssetDescription = {
      ...parsed,
      thumbnail: { contentUrl: thumbnailUrl, ...(encodingFormat !== undefined ? { encodingFormat } : {}) },
    };
    return { body: await serializeAssetDocument(documentUrl(current.url), next), contentType: 'text/turtle' };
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

/** What a name edit found, for the caller to tell "already matches" from "not an asset description". */
export interface NameEditOutcome {
  unparseable: boolean;
}

/**
 * The edit `PodStorePort.update` needs for a changed name. The description is parsed only to tell a
 * document the model reads from one it does not (that is a failure, not "nothing to change"); the
 * edit itself is `edit`'s, which keeps every statement it was not asked to change.
 */
export function nameMutation(
  edit: EditDescription,
  name: string | null,
  outcome: NameEditOutcome,
): (current: Current) => Promise<SerializedDescription | undefined> {
  return async (current) => {
    outcome.unparseable = false;
    if (!(await parseAssetDocumentTtl(current.url, current.body, current.contentType).catch(() => undefined))) {
      outcome.unparseable = true;
      return undefined;
    }
    const body = await edit(current.url, current.body, current.contentType, { name });
    return body === undefined ? undefined : { body, contentType: 'text/turtle' };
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
    storage: deps.storage,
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
