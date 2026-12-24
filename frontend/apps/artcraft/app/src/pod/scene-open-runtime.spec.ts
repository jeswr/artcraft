// AUTHORED-BY Claude Opus 5.6
import type { PodSession } from "@storyteller/pod-session";
import { beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ listed: [] as string[][], answer: (tokens: string[]): unknown => ({ success: true, data: tokens.map((token) => ({ token, media_links: { cdn_url: "x" } })) }), tokens: [] as string[], session: true }));
vi.mock("@storyteller/api", () => ({
  MediaFilesApi: class {
    ListMediaFilesByTokens = async ({ mediaTokens }: { mediaTokens: string[] }) => (world.listed.push(mediaTokens), world.answer(mediaTokens));
  },
}));
vi.mock("./pod-reader", () => ({
  EMPTY_STORE: {},
  createPodReader: () => ({
    begin: () => undefined,
    rejected: () => !world.session,
    open: async () => {
      if (!world.session) throw new TypeError("Session ended");
      return { store: {}, storageRoot: "https://pod.example/" };
    },
    failure: () => "sign-in",
  }),
}));
vi.mock("@storyteller/pod-mirror", () => ({
  listPodScenes: vi.fn(async () => ({ ok: true, rows: [], pending: 0, unreadable: 0, more: 0 })),
  openPodScene: vi.fn(async () => ({ ok: true, name: "Harbour", json: "{}", tokens: world.tokens, leftOut: { elsewhere: 0, invalid: 0, settings: 0 } })),
}));

import { openSceneLibrary } from "./scene-open-runtime";

const library = () => openSceneLibrary({ session: {} as PodSession, webId: "https://pod.example/#me" });
const handle = {} as never;
const all = world.answer;

beforeEach(() => {
  world.listed.length = 0;
  world.tokens = Array.from({ length: 60 }, (_, i) => `m_${i}`);
  world.session = true;
  world.answer = all;
});

it("counts the media this ArtCraft account cannot load, over all batches", async () => {
  expect(await library().open(handle)).toMatchObject({ ok: true, missing: 0 });
  expect(world.listed.flat()).toEqual(world.tokens);
  world.answer = (tokens) => ({ success: true, data: tokens.filter((token) => token !== "m_3" && token !== "m_55").map((token) => ({ token, media_links: { cdn_url: "x" } })) });
  expect(await library().open(handle)).toMatchObject({ missing: 2 });
});

it("says it does not know when ArtCraft could not be asked", async () => {
  world.answer = () => ({ success: false });
  expect(await library().open(handle)).toMatchObject({ ok: true, missing: null });
});

it("answers with sign-in for an ended session, and asks ArtCraft nothing", async () => {
  world.session = false;
  expect(await library().list()).toEqual({ ok: false, reason: "sign-in" });
  expect(await library().open(handle)).toEqual({ ok: false, reason: "sign-in" });
  expect(world.listed).toEqual([]);
});
