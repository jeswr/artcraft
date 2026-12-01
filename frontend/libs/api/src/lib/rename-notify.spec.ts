// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const proxy = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@storyteller/tauri-utils", () => ({ FetchProxy: proxy.fetch }));

import { HOSTED_MEDIA_RENAMED_EVENT } from "./ApiManager.js";
import { MediaFilesApi } from "./MediaFilesApi.js";

const heard: string[] = [];
const onRenamed = (event: Event) => heard.push((event as CustomEvent<{ token: string }>).detail.token);
window.addEventListener(HOSTED_MEDIA_RENAMED_EVENT, onRenamed);

afterEach(() => {
  heard.length = 0;
  proxy.fetch.mockReset();
});

describe("telling the app that a rename was accepted", () => {
  it("names the renamed item once the hosted side accepted it, and stays quiet when it refused", async () => {
    proxy.fetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const accepted = await new MediaFilesApi().RenameMediaFileByToken({ mediaToken: "m_1", name: "New" });
    expect(accepted.success).toBe(true);
    expect(heard).toEqual(["m_1"]);

    proxy.fetch.mockResolvedValue({ ok: true, json: async () => ({ success: false, BadInput: "no" }) });
    const refused = await new MediaFilesApi().RenameMediaFileByToken({ mediaToken: "m_2", name: "Bad" });
    expect(refused.success).toBe(false);
    expect(heard).toEqual(["m_1"]);
  });
});
