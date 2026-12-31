// AUTHORED-BY Claude Opus 5.6
import { afterEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ projects: [] as unknown[], media: [] as unknown[], queries: [] as Record<string, unknown>[] }));
vi.mock("@storyteller/api", () => ({
  FilterEngineCategories: { SCENE: "scene" },
  ProjectsApi: class {
    ListSessionProjects = async (query: Record<string, unknown>) => (world.queries.push(query), world.projects.shift());
  },
  StorytellerApiHostStore: { getInstance: () => ({ getApiSchemeAndHost: () => "https://api.example" }) },
  MediaFilesApi: class {
    ListUserMediaFiles = async (query: Record<string, unknown>) => (world.queries.push(query), world.media.shift());
  },
}));
vi.mock("./pod-notice", () => ({ notifyPodNotice: vi.fn() }));

import { listHostedScenes } from "./scene-runtime";

const row = (token: string, over: Record<string, unknown> = {}) => ({ token, maybe_title: token, media_type: "scene_json", created_at: "2026-01-01T00:00:00Z", updated_at: "r1", media_links: { cdn_url: `https://cdn.example/${token}` }, ...over });
const list = () => listHostedScenes({ username: "alice", ownerId: "user_alice" }, new AbortController().signal);

afterEach(() => {
  world.projects.length = world.media.length = world.queries.length = 0;
});

it("joins the newer and the older list, each to its end, and names every scene once", async () => {
  world.projects.push({ success: true, data: [row("m_a")], pagination: { maybe_next: "c2" } }, { success: true, data: [row("m_b", { updated_at: "project" })], pagination: { maybe_next: null } });
  world.media.push(
    { success: true, data: [row("m_b", { updated_at: "media" }), row("m_ron", { media_type: "scene_ron" })], pagination: { total_page_count: 2 } },
    { success: true, data: [row("m_c")], pagination: { total_page_count: 2 } },
  );
  const { scenes, complete } = await list();
  expect(scenes.map(({ token, revision }) => [token, revision])).toEqual([["m_a", "r1"], ["m_b", "project"], ["m_c", "r1"]]);
  expect(complete).toBe(true);
  expect(world.queries[1]).toMatchObject({ cursor: "c2", filter_project_type: "scene_3d" });
});

it("leaves out scenes of another account, and does not call the library read then", async () => {
  world.projects.push({ success: true, data: [row("m_mine", { maybe_creator_user: { user_token: "user_alice" } }), row("m_theirs", { maybe_creator_user: { user_token: "user_bob" } })] });
  world.media.push({ success: true, data: [], pagination: { total_page_count: 0 } });
  const { scenes, complete } = await list();
  expect(scenes.map(({ token }) => token)).toEqual(["m_mine"]);
  expect(complete).toBe(false);
});

it.each([
  ["newer", { success: false }, { success: true, data: [row("m_b")], pagination: { total_page_count: 1 } }],
  ["older", { success: true, data: [row("m_b")] }, { success: false }],
])("does not call the library read when the %s list failed", async (_name, projects, media) => {
  world.projects.push(projects);
  world.media.push(media);
  const { scenes, complete } = await list();
  expect(scenes).toHaveLength(1);
  expect(complete).toBe(false);
});

it("does not take a repeated project cursor for the end of the list", async () => {
  world.projects.push(...["m_a", "m_b"].map((token) => ({ success: true, data: [row(token)], pagination: { maybe_next: "stuck" } })));
  world.media.push({ success: true, data: [], pagination: { total_page_count: 0 } });
  expect((await list()).complete).toBe(false);
});

it("waits if the media list stops before its advertised end", async () => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push({ success: true, data: [row("m_a")], pagination: { total_page_count: 3 } }, { success: true, data: [], pagination: { total_page_count: 3 } });
  expect((await list()).complete).toBe(false);
});

it("does not trust a page count that shrinks during a walk", async () => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push({ success: true, data: [row("m_a")], pagination: { total_page_count: 3 } }, { success: true, data: [row("m_b")], pagination: { total_page_count: 2 } });
  expect((await list()).complete).toBe(false);
});

it("does not turn a scene missing its file link into a website deletion", async () => {
  world.projects.push({ success: true, data: [row("m_a", { media_links: {} })], pagination: { maybe_next: null } });
  world.media.push({ success: true, data: [], pagination: { total_page_count: 0 } });
  expect((await list()).complete).toBe(false);
});

it("waits when the server repeats the first media page instead of sending the second", async () => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  const first = { success: true, data: [row("m_a")], pagination: { total_page_count: 2 } };
  world.media.push(first, first);
  expect((await list()).complete).toBe(false);
});

it("rejects two different media pages that both claim to be page zero", async () => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push(...["m_a", "m_b"].map((token) => ({ success: true, data: [row(token)], pagination: { current: 0, total_page_count: 2 } })));
  expect((await list()).complete).toBe(false);
});

it.each(["current", "current_page"])("checks the %s media page index and preserves only previously checked pages", async (field) => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push(
    { success: true, data: [row("m_a")], pagination: { [field]: 0, total_page_count: 2 } },
    { success: true, data: [row("m_b")], pagination: { [field]: 2, total_page_count: 2 } },
  );
  const result = await list();
  expect(result.complete).toBe(false);
  expect(result.scenes.map(({ token }) => token)).toEqual(["m_a"]);
});

it("accepts media page zero followed by page one", async () => {
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push(...["m_a", "m_b"].map((token, current) => ({ success: true, data: [row(token)], pagination: { current, total_page_count: 2 } })));
  expect((await list()).complete).toBe(true);
});

it.each([true, false])("does not retire row 101 when a deletion shifts a full media page, shifted=%s", async (shifted) => {
  const rows = Array.from({ length: 102 }, (_, i) => row("m_" + (i + 1)));
  const page = (current: number, rows: unknown[]) => ({ success: true, data: rows.slice(current * 100, (current + 1) * 100), pagination: { current, total_page_count: 2 } });
  const after = shifted ? rows.slice(1) : rows;
  world.projects.push({ success: true, data: [], pagination: { maybe_next: null } });
  world.media.push(page(0, rows), page(1, after), page(0, after));
  const result = await list();
  expect(result.complete).toBe(!shifted);
  if (result.complete) expect(result.scenes.some(({ token }) => token === "m_101")).toBe(true);
});
