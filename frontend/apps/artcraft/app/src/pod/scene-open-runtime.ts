// AUTHORED-BY Claude Opus 5.6
import { MediaFilesApi } from "@storyteller/api";
import { listPodScenes, openPodScene, type PodSceneHandle, type PodSceneList } from "@storyteller/pod-mirror";
import type { PodSceneToOpen } from "@storyteller/pod-mirror-ui";
import type { PodSession } from "@storyteller/pod-session";
import { createPodReader, EMPTY_STORE } from "./pod-reader";

type SceneFailure = Extract<Awaited<ReturnType<typeof openPodScene>>, { ok: false }> | { ok: false; reason: "sign-in" };

/** "Open from my pod" in the 3D Stage: lists the scenes on the pod and reads one. The pod is only read. */
export interface SceneLibrary {
  list(signal?: AbortSignal): Promise<PodSceneList | { ok: false; reason: "sign-in" }>;
  /** The checked scene, and how many of its media this ArtCraft account cannot load. */
  open(handle: PodSceneHandle, signal?: AbortSignal): Promise<PodSceneToOpen | SceneFailure>;
}

export function openSceneLibrary({ session, webId }: { session: PodSession; webId: string }): SceneLibrary {
  const pod = createPodReader(session, webId);
  return {
    async list(signal) {
      pod.begin();
      try {
        const { store } = await pod.open(signal);
        const result = await listPodScenes(store ?? EMPTY_STORE, signal);
        return !result.ok && pod.rejected() ? { ok: false, reason: "sign-in" } : result;
      } catch (error) {
        return { ok: false, reason: pod.failure(error) };
      }
    },
    async open(handle, signal) {
      pod.begin();
      try {
        const { store } = await pod.open(signal);
        const result = await openPodScene(store ?? EMPTY_STORE, handle, signal);
        if (!result.ok) return pod.rejected() ? { ok: false, reason: "sign-in" } : result;
        return { ...result, missing: await countMissing(result.tokens, signal) };
      } catch (error) {
        return { ok: false, reason: pod.failure(error) };
      }
    },
  };
}

const BATCH = 50;

/**
 * How many of a scene's media ArtCraft does not give this account; null when it could not be asked.
 * ArtCraft learns which media the scene names, as it does when the scene loads.
 */
async function countMissing(tokens: readonly string[], signal?: AbortSignal): Promise<number | null> {
  const api = new MediaFilesApi();
  const found = new Set<string>();
  for (let at = 0; at < tokens.length; at += BATCH) {
    const answer = await api.ListMediaFilesByTokens({ mediaTokens: tokens.slice(at, at + BATCH) }, { signal }).catch(() => null);
    if (!answer?.success || !answer.data) return null;
    for (const file of answer.data) if (file.media_links?.cdn_url) found.add(file.token);
  }
  return tokens.filter((token) => !found.has(token)).length;
}
