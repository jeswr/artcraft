import type { DeleteJournal } from '@jeswr/pod-media-store';
import { type Body, type StorageClient, StorageError, type WriteResult } from '@jeswr/storage-client';
import type { CopyJournal } from './journal.js';
import { DEFAULT_MAX_BYTES } from './limits.js';

/** The store re-reads after a lost race. Check every DELETE, including retries and crash recovery. */
export function protectCopies(storage: StorageClient, journal: DeleteJournal & Partial<CopyJournal>): StorageClient {
  async function remember(result: WriteResult, body: Body, name?: string) {
    if (!journal.recordWrite) return;
    // A follow-up HEAD may already describe somebody else's replacement. Only the
    // response itself can stand in for the bytes we sent. The store has already
    // hashed the main binary to make its create name (never take this from a listing).
    const hash = name?.match(/^([a-f0-9]{64})\.[a-z0-9]+$/)?.[1];
    const version = result.etagSource === 'response' && strong(result.etag) ? result.etag : hash ?? (await digest(body));
    await journal.recordWrite(result.url, version);
  }

  async function matches(url: string, signal?: AbortSignal, ifMatch?: string): Promise<boolean> {
    const written = await journal.writtenVersion?.(url);
    if (!written) return false;
    if (strong(written)) {
      return written === (ifMatch ?? (await storage.head(url, { signal, revalidate: true })).etag);
    }
    const read = await storage.read(url, { signal, revalidate: true, maxBytes: DEFAULT_MAX_BYTES });
    if (read.status !== 200 || !strong(read.etag) || (ifMatch !== undefined && read.etag !== ifMatch)) {
      await read.body?.cancel();
      return false;
    }
    return written === (await digest(await read.bytes()));
  }

  return {
    ...storage,
    async create(parent, body, options) {
      const result = await storage.create(parent, body, options);
      if (options?.kind !== 'container' && body !== null) {
        // Losing local evidence must only prevent deletion, never retry a committed write.
        await remember(result, body, options?.name).catch(() => undefined);
      }
      return result;
    },
    async write(url, body, options) {
      // A title or thumbnail edit may preserve another editor's additions. Do
      // not acquire ownership of their document by editing one field.
      const ours = strong(options.ifMatch) && (await matches(url, options.signal, options.ifMatch).catch(() => false));
      const result = await storage.write(url, body, options);
      if (ours) await remember(result, body).catch(() => undefined);
      return result;
    },
    async delete(url, options) {
      const { signal, ifMatch } = options ?? {};
      const refused = () => new StorageError('conflict', { method: 'DELETE', url });
      if (!strong(ifMatch) || !(await matches(url, signal, ifMatch))) throw refused();
      const pending = await journal.list();
      const entry = pending.find((item) => item.descriptionUrl === url);
      if (entry) {
        // The store removes the description first. Leave the whole item visible
        // if either of the files it describes has changed or cannot be verified.
        if (!entry.binaryUrl) throw refused();
        for (const file of [entry.binaryUrl, entry.thumbnailUrl]) {
          if (file && !(await matches(file, signal).catch(() => false))) throw refused();
        }
      } else if (!pending.some((item) => item.phase === 'deleted' && (item.binaryUrl === url || item.thumbnailUrl === url))) {
        throw refused();
      }
      await storage.delete(url, { ...options, ifMatch });
      await journal.recordWrite?.(url, undefined).catch(() => undefined);
    },
  };
}

function strong(etag: string | null | undefined): etag is string {
  return typeof etag === 'string' && /^"[!#-~\x80-\xff]*"$/.test(etag);
}

async function digest(body: Body): Promise<string | undefined> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body)
    : body instanceof Uint8Array ? new Uint8Array(body)
    : body instanceof Blob ? await body.arrayBuffer() : undefined;
  if (!bytes) return undefined;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
