// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { MediaFilesApi } from "./MediaFilesApi.js";
import { ProjectsApi } from "./ProjectsApi.js";

const fetch = vi.hoisted(() => vi.fn());
vi.mock("@storyteller/tauri-utils", () => ({ FetchProxy: fetch }));

it.each(["projects", "media"])("distinguishes missing %s results from an empty library", async (kind) => {
  const list = () => kind === "projects"
    ? new ProjectsApi().ListSessionProjects({ filter_project_type: "scene_3d" })
    : new MediaFilesApi().ListUserMediaFiles({ username: "artist" });
  const reply = (results: unknown) => fetch.mockResolvedValueOnce({
    ok: true, json: async () => ({ success: true, results, pagination: { maybe_next: null, current: 0, total_page_count: 1 } }),
  });
  reply([]);
  expect(await list()).toMatchObject({ success: true, data: [] });
  reply(null);
  expect((await list()).success).toBe(false);
});
