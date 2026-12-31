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
  // The SDK omits directory entries whose HEAD or GET returns 404. Keep
  // their keys so the affected scene waits without blocking other scenes.
  const list = async (signal?: AbortSignal) => {
    const missing = new Set<string>();
    const failed = (url: string, error: unknown): never => {
      if (error instanceof StorageError && error.code === 'not-found') {
        const key = storage.protocol === 'solid' && /\/([a-f0-9]{64})\.(?:ttl|json|txn)$/.exec(url)?.[1];
        if (!key) throw new Error('Incomplete project listing');
        missing.add(key);
      }
      throw error;
    };
    const reader = openProjectDocumentStore({ ...options, storage: {
      ...storage,
      head: (url, opts) => storage.head(url, opts).catch((error) => failed(url, error)),
      read: (url, opts) => storage.read(url, opts).catch((error) => failed(url, error)),
    } });
    if (!reader.ok) return reader;
    const result = await reader.value.list(signal);
    if (result.ok) for (const key of missing) {
      // A GET may still supply the number hint after a failed HEAD.
      const check = await docs.value.get({ key }, signal);
      const row = { key, state: 'damaged' as const, description: check.ok ? check.value.description : undefined };
      result.value.push(row);
    }
    return result;
  };
  return { ok: true, value: { ...docs.value, put, list } };
}
