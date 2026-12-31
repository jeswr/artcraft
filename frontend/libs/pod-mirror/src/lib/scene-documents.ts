import { openProjectDocumentStore, type ProjectDocumentOptions, type PutProjectDocument } from '@jeswr/pod-media-store/documents';
import { StorageError } from '@jeswr/storage-client';

export interface ScenePut extends PutProjectDocument {
  /** A keep marker changes only the JSON. Leave this exact description in place. */
  keepDescription?: string;
}

export function openSceneDocumentStore(options: ProjectDocumentOptions): ReturnType<typeof openProjectDocumentStore> {
  const docs = openProjectDocumentStore(options);
  if (!docs.ok) return docs;
  const { storage } = options;

  const put = async (input: ScenePut) => {
    if (!input.keepDescription) return docs.value.put(input);
    // The SDK serializes only the predicates it knows. For a marker the
    // description is already correct, including any tags the artist added.
    // Keep both SDK preconditions, its transaction and its final verification.
    const marker = openProjectDocumentStore({ ...options, storage: {
      ...storage,
      async write(url, body, opts) {
        if (opts.contentType !== 'text/turtle') return storage.write(url, body, opts);
        const { etag } = await storage.head(url, { signal: opts.signal, revalidate: true });
        if (url !== input.keepDescription || etag !== opts.ifMatch) throw new StorageError('precondition-failed', { method: 'HEAD', url });
        return { url, etag, created: false };
      },
    } });
    return marker.ok ? marker.value.put(input) : marker;
  };
  return { ok: true, value: { ...docs.value, put } };
}
