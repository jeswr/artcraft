// AUTHORED-BY Claude Opus 5.6
import { FilterEngineCategories, MediaFilesApi, ProjectsApi, StorytellerApiHostStore } from "@storyteller/api";
import { createPublicBytesFetcher, type HostedScene, openSceneDocumentStore, openSceneRecords, type PodMirror, SceneMirror } from "@storyteller/pod-mirror";
import { sceneSavedNotice } from "@storyteller/pod-mirror-ui";
import type { PodSession } from "@storyteller/pod-session";
import { browserNetworkPort, sessionPortFor } from "./mirror-ports";
import type { PodStores } from "./mirror-store";
import { notifyPodNotice } from "./pod-notice";

export interface SceneMirrorDeps {
  session: PodSession;
  webId: string;
  /** The signed-in ArtCraft account: its stable id, and the username the hosted lists go by. */
  ownerId: string;
  username: string;
  /** The username signed in right now. */
  currentUsername: () => string | null;
  /** The running asset mirror: item states, pause, library copy and exposure confirmations come from it. */
  mirror: PodMirror;
  /** The running asset mirror's own (`RunningMirror`), so that the pod is set up once for both. */
  documentsOpener: PodStores["documentsOpener"];
}

export interface RunningSceneMirror {
  scenes: SceneMirror;
  dispose(): Promise<void>;
}

/** Builds and starts the scene copier next to a running asset mirror. Throws when its records cannot be opened. */
export async function startSceneMirror({ session, webId, ownerId, username, currentUsername, mirror, documentsOpener }: SceneMirrorDeps): Promise<RunningSceneMirror> {
  const records = await openSceneRecords({ webId, ownerId });
  const fetchBytes = createPublicBytesFetcher();
  const currentHost = () => StorytellerApiHostStore.getInstance().getApiSchemeAndHost();
  const host = currentHost();
  // A conflict and its answer share one notice. Only the toaster's own id reaches the UI.
  const notices = new Map<string, string>();
  const scenes = new SceneMirror({
    records,
    listScenes: (signal) => listHostedScenes({ username, ownerId }, signal),
    sameAccount: () => currentUsername() === username && currentHost() === host,
    fetchScene: async (url, maxBytes, signal) => (await fetchBytes(url, { maxBytes, signal })).text(),
    openDocuments: documentsOpener(openSceneDocumentStore),
    assets: {
      stateOf: (token) => mirror.stateOf(token),
      // The assets' wait for a failing pod is theirs: scenes back off by themselves.
      paused: () => (mirror.summary().waitsForPod ? null : mirror.summary().paused),
      importState: () => mirror.summary().import.state,
      subscribe: (listener) => mirror.subscribe(listener),
    },
    session: sessionPortFor(session, webId),
    network: browserNetworkPort(),
    onSaved: (outcome, token) => {
      notices.set(token, notifyPodNotice(sceneSavedNotice(outcome), notices.get(token)));
    },
  });
  try {
    await scenes.start();
  } catch (error) {
    records.close();
    throw error;
  }
  return {
    scenes,
    async dispose() {
      await scenes.stop().catch(() => undefined);
      records.close();
    },
  };
}

/** Forgets which scenes of an account were copied, when no copier runs for it. */
export async function forgetSceneRecords(account: { webId: string; ownerId: string }): Promise<void> {
  const records = await openSceneRecords(account);
  try {
    await records.clear();
  } finally {
    records.close();
  }
}

const PAGE_SIZE = 100;
/** Stops a list that never ends. */
const MAX_PAGES = 200;

/**
 * The account's 3D scenes. Newer ones are project documents and older ones media files of the scene
 * category, so both lists are read; `complete` is false when either could not be read to its end, or
 * when the project list, which is of whoever is signed in, named another account's scenes.
 */
export async function listHostedScenes({ username, ownerId }: { username: string; ownerId: string }, signal: AbortSignal): Promise<{ scenes: HostedScene[]; complete: boolean }> {
  const found = new Map<string, HostedScene>();
  let invalidRow = false;
  const add = (row: { token: string; maybe_creator_user?: { user_token: string } | null; maybe_title?: string | null; media_type: string; created_at: string; updated_at: string; media_links: { cdn_url: string } }) => {
    // A RON scene is not one the 3D Stage can open.
    if (row.maybe_creator_user && row.maybe_creator_user.user_token !== ownerId) {
      invalidRow = true;
      return;
    }
    if (found.has(row.token) || row.media_type === "scene_ron") return;
    if (!row.token || !row.updated_at || !row.media_links?.cdn_url) {
      invalidRow = true;
      return;
    }
    const createdAt = new Date(row.created_at);
    found.set(row.token, {
      token: row.token,
      title: row.maybe_title ?? null,
      revision: row.updated_at,
      url: row.media_links.cdn_url,
      ...(Number.isNaN(createdAt.getTime()) ? {} : { createdAt }),
    });
  };

  // Overlap between the two APIs is normal. A repeated row within one
  // paged walk means we may have skipped a scene as the list changed.
  const repeated = (rows: readonly { token: string }[], seen: Set<string>) => {
    for (const { token } of rows) {
      if (seen.has(token)) return true;
      seen.add(token);
    }
    return false;
  };

  const projects = new ProjectsApi();
  const listProjects = async (): Promise<boolean> => {
    const cursors = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && !signal.aborted; page++) {
      const answer = await projects.ListSessionProjects({ filter_project_type: "scene_3d", page_size: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      if (!answer.success || !answer.data || repeated(answer.data, seen)) return false;
      answer.data.forEach(add);
      const next = answer.pagination?.maybe_next;
      if (!next) return !!answer.pagination;
      if (cursors.has(next)) return false;
      cursors.add(next);
      cursor = next;
    }
    return false;
  };

  const media = new MediaFilesApi();
  const listMedia = async (): Promise<boolean> => {
    const seen = new Set<string>();
    let expectedPages: number | undefined;
    const readPage = async (page: number) => {
      const answer = await media.ListUserMediaFiles(
        { username, page_index: page, page_size: PAGE_SIZE, filter_engine_categories: [FilterEngineCategories.SCENE], include_user_uploads: true },
        { signal },
      );
      const pagination = answer.pagination;
      if (signal.aborted || !answer.success || !answer.data || !pagination) return;
      if ((pagination.current !== undefined && pagination.current !== page)
        || ("current_page" in pagination && pagination.current_page !== page)) return;
      const pages = pagination.total_page_count;
      if (!Number.isSafeInteger(pages) || pages < 0 || (expectedPages !== undefined && pages !== expectedPages)) return;
      expectedPages = pages;
      return answer.data;
    };
    let boundary: string | undefined;
    for (let page = 0; page < MAX_PAGES && !signal.aborted; page++) {
      const rows = await readPage(page);
      if (!rows || expectedPages === undefined || repeated(rows, seen)) return false;
      if (!rows.length) return page === 0 && expectedPages <= 1;
      if (page >= expectedPages) return false;
      // A deletion can pull the next scene onto the previous full page
      // without changing the page count. Check its edge before trusting the gap.
      if (boundary && (await readPage(page - 1))?.[PAGE_SIZE - 1]?.token !== boundary) return false;
      boundary = rows[PAGE_SIZE - 1]?.token;
      rows.forEach(add);
      if (page + 1 === expectedPages) return true;
    }
    return false;
  };

  // One after the other: a scene in both lists takes the project list's row every time.
  const projectsRead = await listProjects();
  const mediaRead = await listMedia();
  return { scenes: [...found.values()], complete: projectsRead && mediaRead && !invalidRow && !signal.aborted };
}
