// @vitest-environment jsdom
import { HOSTED_MEDIA_RENAMED_EVENT } from "@storyteller/api";
import { afterEach, describe, expect, it, vi } from "vitest";

const base = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("./ApiManager", () => ({
  ApiManager: class {
    getApiSchemeAndHost() {
      return "https://api.example";
    }
    post = base.post;
  },
}));
vi.mock("~/signals", () => ({ authentication: {} }));
vi.mock("~/enums", () => ({ Visibility: {}, FilterEngineCategories: {}, FilterMediaClasses: {}, FilterMediaType: {} }));

import { MediaFilesApi } from "./MediaFilesApi";

const heard: string[] = [];
const onRenamed = (event: Event) => heard.push((event as CustomEvent<{ token: string }>).detail.token);
window.addEventListener(HOSTED_MEDIA_RENAMED_EVENT, onRenamed);
afterEach(() => {
  heard.length = 0;
  base.post.mockReset();
});

describe("the app's rename call announces an accepted rename to the pod mirror", () => {
  it("names the item once accepted, and stays quiet when refused or failed", async () => {
    base.post.mockResolvedValueOnce({ success: true });
    await new MediaFilesApi().RenameMediaFileByToken({ mediaToken: "m_1", name: "New" });
    base.post.mockResolvedValueOnce({ success: false, BadInput: "no" });
    await new MediaFilesApi().RenameMediaFileByToken({ mediaToken: "m_2", name: "Bad" });
    base.post.mockRejectedValueOnce(new Error("offline"));
    await new MediaFilesApi().RenameMediaFileByToken({ mediaToken: "m_3", name: "Lost" });
    expect(heard).toEqual(["m_1"]);
  });
});
