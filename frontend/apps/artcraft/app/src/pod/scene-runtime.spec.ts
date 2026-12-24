// AUTHORED-BY Claude Opus 5.6
import { afterEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ projects: [] as unknown[], media: [] as unknown[], queries: [] as Record<string, unknown>[] }));
vi.mock("@storyteller/api", () => ({
  FilterEngineCategories: { SCENE: "scene" },
  ProjectsApi: class {
    ListSessionProjects = async (query: Record<string, unknown>) => (world.queries.push(query), world.projects.shift());
  },
  MediaFilesApi: class {
    ListUserMediaFiles = async (query: Record<string, unknown>) => (world.queries.push(query), world.media.shift());
  },
}));
vi.mock("./pod-notice", () => ({ notifyPodNotice: vi.fn() }));

import { listHostedScenes } from "./scene-runtime";

const row = (token: string, over: Record<string, unknown> = {}) => ({ token, maybe_title: token, media_type: "scene_json", created_at: "2026-01-01T00:00:00Z", updated_at: "r1", media_links: { cdn_url: `https://cdn.example/${token}` }, ...over });
const list = () => listHostedScenes("alice", new AbortController().signal);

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
