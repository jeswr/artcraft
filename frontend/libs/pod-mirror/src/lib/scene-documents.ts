import { openProjectDocumentStore, type ProjectDocumentOptions, type PutProjectDocument } from '@jeswr/pod-media-store/documents';
import { StorageError } from '@jeswr/storage-client';

const PROJECT_FILE = /\/([a-f0-9]{64})\.(?:ttl|json|txn)$/;

export interface ScenePut extends PutProjectDocument {
  /** A keep marker changes only the JSON. Leave this exact description in place. */
  keepDescription?: string;
  checkedKeys?: ReadonlySet<string>;
}

export function openSceneDocumentStore(options: ProjectDocumentOptions): ReturnType<typeof openProjectDocumentStore> {
  const docs = openProjectDocumentStore(options);
  if (!docs.ok) return docs;
  const { storage } = options;

  const put = async (input: ScenePut) => {
    if (!input.keepDescription && !input.checkedKeys) return docs.value.put(input);
    let checking = storage.protocol === 'solid';
    const writer = openProjectDocumentStore({ ...options, storage: {
      ...storage,
      // Reuse the SDK's directory lookup before it reserves the write.
      // A newly restored file needs a fresh decision, even across windows.
      async *listAll(parent, opts) {
        const check = checking && parent === options.libraryUrl + 'projects/' && input.checkedKeys;
        if (check) checking = false;
        for await (const entry of storage.listAll(parent, opts)) {
          const key = check && PROJECT_FILE.exec(entry.url)?.[1];
          if (check && key && !check.has(key)) throw new StorageError('conflict', { method: 'GET', url: parent });
          yield entry;
        }
      },
      // The SDK serializes only the predicates it knows. The marker needs
      // no Turtle change. Keep both preconditions and the final verification.
      async write(url, body, opts) {
        if (!input.keepDescription || opts.contentType !== 'text/turtle') return storage.write(url, body, opts);
        const { etag } = await storage.head(url, { signal: opts.signal, revalidate: true });
        if (url !== input.keepDescription || etag !== opts.ifMatch) throw new StorageError('precondition-failed', { method: 'HEAD', url });
        return { url, etag, created: false };
      },
    } });
    return writer.ok ? writer.value.put(input) : writer;
  };
  // The SDK omits directory entries whose HEAD or GET returns 404. Keep
  // their keys so the affected scene waits without blocking other scenes.
  const list = async (signal?: AbortSignal) => {
    const missing = new Set<string>();
    const failed = (url: string, error: unknown): never => {
      if (error instanceof StorageError && error.code === 'not-found') {
        const key = storage.protocol === 'solid' && PROJECT_FILE.exec(url)?.[1];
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
