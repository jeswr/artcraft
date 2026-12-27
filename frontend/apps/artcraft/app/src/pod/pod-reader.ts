// AUTHORED-BY Claude Opus 5.6
import { createMemoryJournal } from "@jeswr/pod-media-store";
import { openProjectDocumentStore, type ProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createPodClient } from "@jeswr/storage-client";
import { openCreativeAssetStore, type PodReadFailure } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { profileDocumentOf } from "./mirror-store";

export type PodOpenFailure = PodReadFailure | "sign-in";

/** `store` is null for a pod without an ArtCraft library. */
export type OpenedPod = { store: Pick<ProjectDocumentStore, "list" | "get"> | null; storageRoot: string };

export const EMPTY_STORE: Pick<ProjectDocumentStore, "list" | "get"> = {
  list: async () => ({ ok: true, value: [] }),
  get: async () => ({ ok: false, error: { kind: "not-found", reason: "no-library" } }),
};

/**
 * The project documents of a pod, to read only, for "Open from my pod".
 * Every pod request goes through the session's background fetch for the gallery, read per request:
 * it never opens the browser or the app's dialog, an address the window may not contact is refused
 * and recorded for the gallery, and an ended session stops reads. The store is opened read only:
 * its exposure probe answers "unknown" and nothing allows an unknown container, so a pod without a
 * library gets none created (the list is empty) and no write could pass the store's own gate.
 */
export function createPodReader(session: PodSession, webId: string) {
  let rejected = false;
  const podFetch: typeof fetch = async (input, init) => {
    const current = session.getBackgroundFetch("gallery");
    if (!current) {
      rejected = true;
      throw new TypeError("Session ended");
    }
    const response = await current(input, init);
    if (response.status === 401) rejected = true;
    return response;
  };

  let opened: { signal: AbortSignal | undefined; pending: Promise<OpenedPod> } | null = null;
  return {
    /** Call before each read: what an earlier one ran into does not count. */
    begin: () => void (rejected = false),
    /** The pod refused the session, or there is none. */
    rejected: () => rejected,
    open(signal?: AbortSignal): Promise<OpenedPod> {
      // Closing a picker cancels its discovery. A new picker must not inherit that
      // cancellation, even when the old request is still settling.
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (opened && !opened.signal?.aborted) return opened.pending;
      const pending: Promise<OpenedPod> = (async () => {
        const { storage, features } = await createPodClient({ fetch: podFetch, storage: profileDocumentOf(webId), ...(signal ? { signal } : {}) });
        const typeIndex = createTypeIndex({ storage, features, profile: webId, fetch: podFetch });
        const unknown = async () => "unknown" as const;
        const media = await openCreativeAssetStore({ storage, features, typeIndex, exposure: unknown, journal: createMemoryJournal(), ...(signal ? { signal } : {}) });
        if (!media.ok) throw media.error;
        const library = await media.value.ensureLibrary(signal ? { signal } : {});
        if (!library.ok) throw library.error;
        if (!library.value.url) return { store: null, storageRoot: storage.root };
        const documents = openProjectDocumentStore({ storage, typeIndex, exposure: unknown, libraryUrl: library.value.url });
        if (!documents.ok) throw documents.error;
        return { store: documents.value, storageRoot: storage.root };
      })().then(
        (pod) => {
          // The library may be made a moment later: a pod without one is opened afresh next time.
          if (pod.store === null && opened?.pending === pending) opened = null;
          return pod;
        },
        (error: unknown) => {
          if (opened?.pending === pending) opened = null;
          throw error;
        },
      );
      opened = { signal, pending };
      return pending;
    },
    failure(error: unknown): PodOpenFailure {
      if (rejected) return "sign-in";
      const kind = (error as { kind?: unknown } | null)?.kind;
      if (kind === "forbidden") return "forbidden";
      if (kind === "offline" || error instanceof TypeError) return "offline";
      return "failed";
    },
  };
}
