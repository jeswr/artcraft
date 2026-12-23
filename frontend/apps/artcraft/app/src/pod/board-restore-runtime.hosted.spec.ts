// @vitest-environment node
// AUTHORED-BY Claude Opus 5.5
import "fake-indexeddb/auto";
import { createMemoryJournal, type ExposureCheck } from "@jeswr/pod-media-store";
import { openProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import {
  buildPodBoardContent,
  type HostedMediaFile,
  journalAccount,
  type LocalBoardParts,
  openCreativeAssetStore,
  openMirrorJournal,
} from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";
import { describe, expect, it, vi } from "vitest";
import { HTTP_POD_ROOT, httpPod } from "./__fixtures__/http-pod";
import { WEB_ID } from "./__fixtures__/seeded-pod";
import { openBoardRestore } from "./board-restore-runtime";

// Webview round 10, R10-2: a board restored on the computer that copied its pictures came back with
// placeholders. The asset mirror keeps its pairings under the hosted user on one API origin, so the
// restore must read them under that same key. The hosted client is a stand-in (it needs a window);
// the journal is the real IndexedDB one the mirror writes.
const HOST = "https://api.example";
const USERNAME = "alice";
const TOKEN = "m_picture";
const getMediaFiles = vi.fn(async (tokens: readonly string[]) => ({
  ok: true as const,
  value: tokens.map(
    (token) => ({ token, media_type: "png", media_class: "image", media_links: { cdn_url: `https://cdn.example/${token}.png` } }) as HostedMediaFile,
  ),
}));
vi.mock("./mirror-hosted", () => ({ createHostedClient: () => ({ currentHost: () => HOST, getMediaFiles }) }));

describe("Boards on my pod: pictures this computer copied (R10-2)", () => {
  it("brings a picture back from the hosted library, not as a placeholder", async () => {
    const descriptionUrl = `${HTTP_POD_ROOT}creative-assets/2026/12/picture`;
    const pod = await podWithPictureBoard(descriptionUrl);
    const journal = await openMirrorJournal();
    await journal.create({
      ...journalAccount({ webId: WEB_ID, username: USERNAME }, HOST),
      token: TOKEN, state: "saved", attempts: 0, createdAt: 0, updatedAt: 0, descriptionUrl,
    });
    journal.close();

    const inserted: LocalBoardParts[] = [];
    const podFetch = pod.fetch;
    const session = { getBackgroundFetch: () => podFetch, getFetch: vi.fn() } as unknown as PodSession;
    const runtime = await openBoardRestore({
      session, webId: WEB_ID, ownerId: "user_a", username: USERNAME, stateOf: () => undefined,
      boards: { get: () => undefined }, insert: (parts) => { inserted.push(parts); return true; }, local: () => undefined, replace: () => false, placeholderSrc: "data:image/svg+xml,x",
    });
    const listed = await runtime.list();
    if (!listed.ok) throw new Error(listed.reason);
    const result = await runtime.restore(listed.rows[0]!.handle);
    runtime.close();

    expect(result).toMatchObject({ ok: true, report: { fromLibrary: 1, placeholders: 0 } });
    expect(getMediaFiles.mock.calls.map(([tokens]) => [...tokens])).toEqual([[TOKEN]]);
    const item = Object.values(inserted[0]!.board.items)[0]!;
    expect(item).toMatchObject({ mediaId: TOKEN });
    expect((item as { src?: string }).src).not.toBe("data:image/svg+xml,x");
  });
});

async function podWithPictureBoard(descriptionUrl: string) {
  const data = createMemoryStorage({ protocol: "solid", root: HTTP_POD_ROOT });
  await data.write(`${HTTP_POD_ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: "text/turtle", ifMatch: "*" });
  const typeIndex = createTypeIndex({ storage: data, features: data.features, profile: WEB_ID });
  const exposure: ExposureCheck = async () => "private";
  const media = await openCreativeAssetStore({ storage: data, features: data.features, typeIndex, exposure, journal: createMemoryJournal() });
  if (!media.ok) throw new Error("media");
  const library = await media.value.ensureLibrary({});
  if (!library.ok || !library.value.url) throw new Error("library");
  const documents = openProjectDocumentStore({ storage: data, typeIndex, exposure, libraryUrl: library.value.url });
  if (!documents.ok) throw new Error("documents");
  const board = {
    id: "b1", name: "Pictures", ownerId: "user_a", itemOrder: ["p"], sections: [],
    items: {
      p: { id: "p", kind: "image", mediaId: TOKEN, src: "https://cdn.example/old.png", sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0, naturalW: 1, naturalH: 1, caption: "" },
    },
  };
  const stateOf = (token: string) => (token === TOKEN ? { kind: "saved" as const, descriptionUrl, thumbnail: "none" as const } : undefined);
  const built = await buildPodBoardContent(board, null, stateOf, HTTP_POD_ROOT, "copy-5678-abcd");
  if (!built.ok) throw new Error("built");
  const put = await documents.value.put({ localId: "copy-5678-abcd", name: built.name, hasPart: built.hasPart, json: built.json, schemaVersion: "artcraft-mood-board/1", dateCreated: new Date(), dateModified: new Date() });
  if (!put.ok) throw new Error(put.error.reason);
  return httpPod(data);
}
