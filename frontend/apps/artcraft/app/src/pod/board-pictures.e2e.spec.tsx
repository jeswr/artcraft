// @vitest-environment node
// AUTHORED-BY Claude Opus 5.6
import "fake-indexeddb/auto";
import { createMemoryJournal, type ExposureCheck } from "@jeswr/pod-media-store";
import { openProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PodGalleryProvider, type PodLibrary } from "@storyteller/pod-gallery";
import { buildPodBoardContent, type HostedMediaFile, openCreativeAssetStore } from "@storyteller/pod-mirror";
import { ADD_LABEL, type HostedRelay, PodRelayProvider } from "@storyteller/pod-relay";
import type { PodSession } from "@storyteller/pod-session";
import { createElement, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * "Bringing a board back on a second computer": one computer saves a board and its pictures to the
 * pod; another, whose journals are empty, opens it. The pod is a memory storage behind HTTP; the
 * store, the loaders, the restore, the moodboard, the relay and the journals are the app's own. Only
 * the canvas engine, picture decoding and ArtCraft's servers are stand-ins.
 */
const HOST = "https://api.example";
const USERNAME = "alice";
// The pod's code needs the platform's own Blob, Uint8Array and AbortSignal, which jsdom replaces; so
// the page's globals are added beside them, before anything that draws is loaded.
await vi.hoisted(async () => {
  // @ts-expect-error jsdom comes with vitest; its types are not installed
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/", pretendToBeVisual: true });
  const page = window as unknown as Record<string, unknown>;
  const target = globalThis as unknown as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(window)) if (!(key in target)) Object.defineProperty(target, key, { configurable: true, writable: true, value: page[key] });
  for (const key of ["window", "navigator", "localStorage", "Event", "CustomEvent"]) Object.defineProperty(target, key, { configurable: true, writable: true, value: key === "window" ? globalThis : page[key] });
  target.IS_REACT_ACT_ENVIRONMENT = true;
  target.addEventListener = window.addEventListener.bind(window);
  target.removeEventListener = window.removeEventListener.bind(window);
  target.dispatchEvent = window.dispatchEvent.bind(window);
});
const hosted = vi.hoisted(() => ({ files: new Map<string, unknown>(), asked: [] as string[][] }));
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {}, Animation: class { start() {} stop() {} } } }));
vi.mock("react-konva", async () => {
  const { createElement: h, forwardRef } = await import("react");
  const box = (name: string) => forwardRef((props: { children?: ReactNode; image?: unknown; text?: string; id?: string }, _ref) =>
    h("div", { "data-konva": name, "data-node": props.id, "data-image": props.image instanceof HTMLCanvasElement ? `painted ${props.image.width}x${props.image.height}` : props.image instanceof HTMLImageElement ? props.image.src : undefined }, props.text, props.children));
  return Object.fromEntries(["Stage", "Layer", "Rect", "Line", "Group", "Transformer", "Image", "Text", "Shape"].map((n) => [n, box(n)]));
});
vi.mock("../../../../../libs/components/moodboard/src/lib/canvas/MoodboardBackground", () => ({ MoodboardBackground: () => null }));
vi.mock("../../../../../libs/components/moodboard/src/lib/canvas/interactions/useSelection", () => ({ useSelection: () => undefined }));
vi.mock("../../../../../libs/components/moodboard/src/lib/canvas/interactions/useTransformer", () => ({ useTransformer: () => ({ current: null }) }));
vi.mock("../../../../../libs/components/moodboard/src/lib/canvas/interactions/useViewportControls", () => ({ useViewportControls: () => undefined }));
vi.mock("./mirror-hosted", () => ({
  createHostedClient: () => ({
    currentHost: () => "https://api.example",
    getMediaFiles: async (tokens: string[]) => {
      hosted.asked.push([...tokens]);
      return { ok: true, value: tokens.flatMap((t) => hosted.files.get(t) ?? []) };
    },
  }),
}));
vi.mock("~/signals", () => ({
  authentication: { userInfo: Object.assign({ peek: () => ({ user_token: "user_a", username: "alice" }) }, { value: { user_token: "user_a", username: "alice" } }) },
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@storyteller/ui-toaster", () => ({ toast }));

import { EXTERNAL_MEDIA_SRC, importBoard, MoodboardWorkspace, switchActiveBoard, useBoardLibraryStore, useMoodboardStore } from "@storyteller/ui-moodboard";
import { moodboardSource, toMoodboard } from "../pages/PageMoodboard/moodboardBoardSource";
import { HTTP_POD_ROOT, httpPod } from "./__fixtures__/http-pod";
import { WEB_ID } from "./__fixtures__/seeded-pod";
import { useBoardPodMedia } from "./BoardPodMedia";
import { openBoardRestore } from "./board-restore-runtime";
import { buildPodLibrary } from "./gallery-runtime";
import { startRelay } from "./relay-runtime";

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: async () => undefined });
  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 16 });
  Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 16 });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({ drawImage: () => undefined })) as never);
});
afterEach(cleanup);
afterAll(() => {
  vi.restoreAllMocks();
});

function png(seed: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0]);
  for (let i = 29; i < 40; i++) bytes[i] = (seed * 31 + i) & 0xff;
  return bytes;
}
const exposure: ExposureCheck = async () => "private";

/** The first computer: two pictures and the board that shows them, saved as its copier saves them. */
async function firstComputer() {
  const data = createMemoryStorage({ protocol: "solid", root: HTTP_POD_ROOT });
  await data.write(`${HTTP_POD_ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: "text/turtle", ifMatch: "*" });
  const typeIndex = createTypeIndex({ storage: data, features: data.features, profile: WEB_ID });
  const media = await openCreativeAssetStore({ storage: data, features: data.features, typeIndex, exposure, journal: createMemoryJournal() });
  if (!media.ok) throw new Error("media");
  const saved = new Map<string, string>();
  for (const [n, name] of ["Fox", "Heron"].entries()) {
    const put = await media.value.put({ bytes: new Blob([png(n) as BlobPart]), contentType: "image/png", extension: ".png", createdAt: new Date("2026-12-01T10:00:00Z"), description: { kind: "image", name, dateCreated: new Date("2026-12-01T10:00:00Z") } });
    if (!put.ok) throw new Error(put.error.kind);
    saved.set(`m_${name}`, put.value.descriptionUrl);
  }
  const documents = openProjectDocumentStore({ storage: data, typeIndex, exposure, libraryUrl: media.value.library! });
  if (!documents.ok) throw new Error("documents");
  const picture = { kind: "image", src: "https://cdn.example/old.png", naturalW: 16, naturalH: 16 };
  const item = { ...picture, sectionId: null, createdAt: 1, tags: [], aspect: 1, rating: 0 };
  const node = { ...picture, parentId: null, x: 0, y: 0, width: 200, height: 200, rotation: 0, zIndex: 0 };
  const board = {
    id: "b1", name: "Animals", ownerId: "user_a", itemOrder: ["fox", "heron", "lost"], sections: [],
    items: { fox: { ...item, id: "fox", mediaId: "m_Fox", caption: "A fox" }, heron: { ...item, id: "heron", mediaId: "m_Heron", caption: "" }, lost: { ...item, id: "lost", mediaId: null, caption: "" } },
  };
  const canvas = { nodes: { n1: { ...node, id: "n1", mediaId: "m_Fox" } }, rootOrder: ["n1"], viewport: { zoom: 1, pan: { x: 0, y: 0 } }, canvasSize: { width: 800, height: 600 }, gridSpacing: 20, snapEnabled: false };
  const stateOf = (token: string) => (saved.has(token) ? { kind: "saved" as const, descriptionUrl: saved.get(token)!, thumbnail: "none" as const } : undefined);
  const built = await buildPodBoardContent(board as never, canvas as never, stateOf, HTTP_POD_ROOT, "copy-1234-abcd");
  if (!built.ok) throw new Error(built.reason);
  const put = await documents.value.put({ localId: "copy-1234-abcd", name: built.name, hasPart: built.hasPart, json: built.json, schemaVersion: "artcraft-mood-board/1", dateCreated: new Date(), dateModified: new Date() });
  if (!put.ok) throw new Error(put.error.reason);
  return { data, json: built.json };
}

/** The second computer's page: the moodboard with the pod host, over the same pod. */
function Page() {
  const { host, dialog } = useBoardPodMedia();
  return (
    <>
      <MoodboardWorkspace adapter={{ sendToGeneration: () => undefined }} externalMedia={host} />
      {dialog}
    </>
  );
}

describe("a board opened on a second computer", () => {
  it("shows its pictures from the pod in Grid and Canvas, and adding them makes them ordinary items without touching the pod", async () => {
    const { data, json } = await firstComputer();
    const pod = httpPod(data);
    const session = { getBackgroundFetch: () => pod.fetch } as unknown as PodSession;
    const uploads: { maybe_title?: string }[] = [];
    let library: Promise<PodLibrary> | null = null;
    const openLibrary = () => (library ??= buildPodLibrary({ getFetch: () => pod.fetch, getSessionKey: () => WEB_ID, webId: WEB_ID, signal: new AbortController().signal }));
    let relay: Promise<HostedRelay> | null = null;
    const openRelay = () =>
      (relay ??= startRelay({
        openLibrary,
        account: () => ({ webId: WEB_ID, username: USERNAME, host: HOST }),
        upload: {
          UploadImage: async (input: { maybe_title?: string }) => {
            uploads.push(input);
            const token = `m_up${uploads.length}`;
            hosted.files.set(token, { token, media_type: "png", media_class: "image", media_links: { cdn_url: `https://cdn.example/${token}.png` } } as HostedMediaFile);
            return { success: true, data: token };
          },
          UploadNewVideo: async () => ({ success: false }),
        } as never,
        lookup: async (token) => (hosted.files.has(token) ? { state: "found", url: `https://cdn.example/${token}.png` } : { state: "gone" }),
      }).then((running) => running.relay));

    // Open from my pod.
    const runtime = await openBoardRestore({
      session, webId: WEB_ID, ownerId: "user_a", username: USERNAME, stateOf: () => undefined,
      boards: { get: () => undefined }, insert: (parts) => importBoard(toMoodboard(parts)), local: () => undefined, replace: () => false, placeholderSrc: EXTERNAL_MEDIA_SRC,
    });
    const listed = await runtime.list();
    if (!listed.ok) throw new Error(listed.reason);
    const result = await runtime.restore(listed.rows[0]!.handle);
    expect(result).toMatchObject({ ok: true, report: { fromLibrary: 0, placeholders: 2, neverSaved: 1 } });
    runtime.close();
    const boardId = Object.keys(useBoardLibraryStore.getState().boards)[0]!;
    switchActiveBoard(boardId);

    const page = (
      <PodGalleryProvider access={{ sessionKey: WEB_ID, open: openLibrary }}>
        <PodRelayProvider access={{ sessionKey: `${WEB_ID}\n${USERNAME}`, open: openRelay }}>{createElement(Page)}</PodRelayProvider>
      </PodGalleryProvider>
    );
    render(page);

    // Grid: both pictures are painted; the one never saved says so. No pod address in the page.
    await waitFor(() => expect(document.querySelectorAll("canvas")).toHaveLength(2), { timeout: 8000 });
    expect(screen.getByRole("img", { name: "A fox" }).tagName).toBe("CANVAS");
    expect(screen.getByText("Not saved to your pod")).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/blob:|css\.example|creative-assets/);
    expect(screen.queryByRole("button", { name: "Use as reference" })).toBeNull();
    expect(screen.getAllByRole("button", { name: ADD_LABEL })).toHaveLength(2);

    // Canvas: the same picture, painted.
    act(() => useBoardLibraryStore.getState().setViewMode("canvas"));
    await waitFor(() => expect(document.querySelector('[data-node="n1"]')?.getAttribute("data-image")).toBe("painted 16x16"));
    expect(document.body.innerHTML).not.toMatch(/blob:|css\.example|creative-assets/);

    // Add it from the canvas: asked first, with what is sent; nothing is sent before the answer.
    act(() => useMoodboardStore.getState().setSelection(["n1"]));
    fireEvent.click(await screen.findByRole("button", { name: ADD_LABEL }));
    const upload = await screen.findByRole("button", { name: "Upload" }, { timeout: 8000 });
    expect(screen.getByText("Fox")).toBeTruthy();
    expect(uploads).toHaveLength(0);
    fireEvent.click(upload);
    await waitFor(() => expect(useMoodboardStore.getState().nodes.n1).toMatchObject({ mediaId: "m_up1", src: "https://cdn.example/m_up1.png" }), { timeout: 8000 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.maybe_title).toBe("Fox");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added to your ArtCraft library."));
    // The same picture on the grid is an ordinary item too; the other one still is not.
    const board = useBoardLibraryStore.getState().boards[boardId]!;
    expect(board.items.fox).toMatchObject({ mediaId: "m_up1" });
    expect(board.items.heron).toMatchObject({ mediaId: null });
    expect(screen.queryByRole("button", { name: ADD_LABEL })).toBeNull();

    // The board's pod copy would be written exactly as it is, and nothing was sent. (The stage's
    // measured size is view-only: the copier leaves it out of its comparison too.)
    const written = (text: string) => {
      const { canvas, ...rest } = JSON.parse(text) as { canvas: Record<string, unknown> };
      return { ...rest, canvas: { ...canvas, canvasSize: null } };
    };
    const again = await buildPodBoardContent(moodboardSource().get(boardId)!, moodboardSource().canvasFor(boardId), () => undefined, HTTP_POD_ROOT, "copy-1234-abcd");
    expect(again.ok && written(again.json)).toEqual(written(json));
    expect(pod.requests.filter((r) => !["GET", "HEAD", "OPTIONS"].includes(r.method))).toEqual([]);

    // The pairing is this computer's own: opened anew, the board shows the library's picture.
    cleanup();
    act(() => useBoardLibraryStore.setState((s) => {
      const b = s.boards[boardId]!;
      return { viewMode: "grid", boards: { ...s.boards, [boardId]: { ...b, items: { ...b.items, fox: { ...b.items.fox!, mediaId: null, src: EXTERNAL_MEDIA_SRC } as never } } } };
    }));
    render(page);
    await waitFor(() => expect(useBoardLibraryStore.getState().boards[boardId]!.items.fox).toMatchObject({ mediaId: "m_up1" }), { timeout: 8000 });
    // The ArtCraft servers were asked only about the picture paired here.
    expect(hosted.asked.flat().every((token) => token === "m_up1")).toBe(true);
    expect(uploads).toHaveLength(1);
  }, 40_000);
});
