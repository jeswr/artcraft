import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asset, contentUrl, gifBomb, loopingGif, mp4, page, png, pngFiles, reducedMotion, serveBlobs, stillPng, testPod, thumbUrl } from "./podTestKit";
import { mount } from "./podMount";

afterEach(cleanup);

async function openItem(name: string) {
  const tile = await screen.findByRole("button", { name });
  fireEvent.click(tile);
  return { tile, dialog: await screen.findByRole("dialog", { name }) };
}

describe("the pod viewer: a refreshed description", () => {
  it("reads the original exactly once when source.get answers with a fresh object for the same file", async () => {
    // get answers while the original is still in flight, then again after it is shown.
    const pod = testPod([page([asset(1)])], { files: pngFiles(1), get: () => asset(1, { description: "refreshed" }) });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(within(dialog).getByText("refreshed")).toBeTruthy());
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    await act(async () => undefined);
    expect(pod.reads.filter((url) => url === contentUrl(1))).toHaveLength(1);
    expect(pod.viewerCounts.acquired).toBe(1);
    expect(pod.viewerCounts.released).toBe(0);
  });
});

describe("the pod viewer", () => {
  it("shows the item with its prompt first, and what the pod wrote as plain text", async () => {
    const pod = testPod([page([asset(1, { description: "see https://evil.example/x <b>bold</b>", prompt: "<script>alert(1)</script>" })])], { files: pngFiles(1) });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    expect(within(dialog).getAllByRole("heading").map((node) => node.textContent)).toEqual(["Item 1", "Prompt", "Description", "Information"]);
    // Text from the pod is text: no link, no element, no script.
    expect(within(dialog).getByText("see https://evil.example/x <b>bold</b>")).toBeTruthy();
    expect(within(dialog).getByText("<script>alert(1)</script>")).toBeTruthy();
    expect(dialog.querySelector("a, b, script")).toBeNull();
    // Nothing is offered that cannot be done: no relay, no saver, no way to delete, so no action at all.
    expect(dialog.querySelector("[aria-disabled], [disabled]")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Edit|Add|Delete|Save/ })).toBeNull();
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    expect(pod.reads).toContain(contentUrl(1));
  });

  it("copies the prompt, and says so only when it was copied", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mount(testPod([page([asset(1, { prompt: "a red boat" })])], { files: pngFiles(1) }));
    const { dialog } = await openItem("Item 1");
    const copy = within(dialog).getByRole("button", { name: "Copy prompt" });
    fireEvent.click(copy);
    await waitFor(() => expect(copy.textContent).toBe("Copied"));
    expect(writeText).toHaveBeenCalledWith("a red boat");
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(copy);
    await waitFor(() => expect(copy.textContent).toBe("Couldn't copy"));
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("moves to the next and previous item with the arrow keys, and returns focus to the last one shown", async () => {
    const pod = testPod([page([asset(3), asset(2), asset(1)])], { files: pngFiles(3) });
    mount(pod);
    await openItem("Item 2");
    const at = (name: string) => screen.findByRole("dialog", { name });
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(within(await at("Item 1")).queryByRole("button", { name: "Next item" })).toBeNull();
    fireEvent.keyDown(document.body, { key: "ArrowRight" }); // the end: stays
    fireEvent.click(within(await at("Item 1")).getByRole("button", { name: "Previous item" }));
    await at("Item 2");
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await at("Item 3");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Item 3" }));
  });

  it("asks the store for the item when it opens it", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    mount(pod);
    await openItem("Item 1");
    await waitFor(() => expect(pod.source.get).toHaveBeenCalledTimes(1));
  });

  it("moves focus in, keeps Tab inside, and on Escape closes only itself and returns focus to the tile", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const { onClose } = mount(pod);
    const { tile, dialog } = await openItem("Item 1");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Close" }));

    // Tab from the last control wraps to the first, and Shift+Tab from the first wraps to the last.
    const stops = Array.from(dialog.querySelectorAll<HTMLElement>("button"));
    stops[stops.length - 1]!.focus();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(stops[0]);
    expect(fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(stops[stops.length - 1]);
    // Focus that has left the viewer (on the page body, or on a tile behind it) is brought back in.
    tile.focus();
    expect(fireEvent.keyDown(tile, { key: "Tab" })).toBe(false);
    expect(dialog.contains(document.activeElement)).toBe(true);
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: "Tab" })).toBe(false);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // The gallery's own Escape handling (a capture listener on the document) never sees it.
    const gallery = vi.fn();
    document.addEventListener("keydown", gallery, true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", gallery, true);
    expect(gallery).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(tile);
  });

  it("chooses the element from the type the loader sniffed, not the one the pod declared", async () => {
    const files = pngFiles(1);
    files.set(contentUrl(1), { bytes: png(1) });
    const pod = testPod([page([asset(1, { kind: "video", declaredType: "video/mp4" })])], { files });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("img")).toBeTruthy());
    expect(dialog.querySelector("video")).toBeNull();
  });

  it("shows real video in a <video> that cannot be dragged, downloaded, cast or popped out", async () => {
    const files = pngFiles(1);
    files.set(contentUrl(1), { bytes: mp4() });
    const pod = testPod([page([asset(1, { kind: "video", declaredType: "image/png" })])], { files });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    const video = await waitFor(() => {
      const node = dialog.querySelector("video");
      expect(node).toBeTruthy();
      return node as HTMLVideoElement;
    });
    expect(video.getAttribute("src")).toMatch(/^blob:/);
    expect(video.getAttribute("draggable")).toBe("false");
    expect(video.hasAttribute("disablepictureinpicture")).toBe(true);
    expect(video.hasAttribute("disableremoteplayback")).toBe(true);
    expect(video.getAttribute("controlslist")).toContain("nodownload");
    expect(fireEvent.dragStart(video)).toBe(false);
    expect(fireEvent.contextMenu(video)).toBe(false);
    expect(dialog.querySelector("img")).toBeNull();
  });

  it("cannot drag the picture out of the viewer, nor out of a tile", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const { container } = mount(pod);
    await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
    const tileImage = container.querySelector("img")!;
    expect(tileImage.getAttribute("draggable")).toBe("false");
    expect(fireEvent.dragStart(tileImage)).toBe(false);
    expect(fireEvent.contextMenu(tileImage)).toBe(false);
    const { dialog } = await openItem("Item 1");
    const image = await waitFor(() => {
      const node = dialog.querySelector("img");
      expect(node).toBeTruthy();
      return node as HTMLImageElement;
    });
    expect(image.getAttribute("draggable")).toBe("false");
    expect(fireEvent.dragStart(image)).toBe(false);
    expect(fireEvent.contextMenu(image)).toBe(false);
  });

  it("refuses the decompression-bomb GIF from the review: 1x1 logical screen, 65535x65535 frame", async () => {
    const files = pngFiles(1);
    files.set(contentUrl(1), { bytes: gifBomb() });
    const pod = testPod([page([asset(1, { declaredType: "image/gif" })])], { files });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(within(dialog).getByTestId("pod-viewer-placeholder")).toBeTruthy());
    expect(dialog.querySelector("img, video")).toBeNull();
    // Nothing was made for the bomb: the only object URL is the grid's thumbnail.
    expect(pod.objectUrls.createObjectURL).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByTestId("pod-viewer-placeholder").textContent).toMatch(/too large|Couldn't|can't be previewed/i);
  });

  it("shows a model by its thumbnail only and never reads its file", async () => {
    const pod = testPod([page([asset(1, { kind: "model3d", declaredType: "model/gltf-binary" })])], { files: pngFiles(1) });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    expect(pod.reads).not.toContain(contentUrl(1));
    expect(pod.reads).toContain(thumbUrl(1));
  });

  it("says a model without a thumbnail has no preview", async () => {
    const pod = testPod([page([asset(1, { kind: "model3d", thumbnail: null })])]);
    mount(pod);
    const { dialog } = await openItem("Item 1");
    expect(within(dialog).getByText("No preview for 3D models in your pod yet")).toBeTruthy();
    expect(pod.reads).toEqual([]);
  });

  it("shows an ended session (a purge while it is open) as not loaded and releases its hold", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("img")).toBeTruthy());
    expect(pod.viewerCounts.acquired).toBe(1);
    act(() => pod.viewerLoader.purge());
    expect(dialog.querySelector("img")).toBeNull();
    expect(within(dialog).getByTestId("pod-viewer-placeholder").textContent).toContain("Not loaded");
    expect(pod.objectUrls.revokeObjectURL).toHaveBeenCalled();
  });

  it("releases the original when it closes", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("img")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(pod.viewerCounts.released).toBe(pod.viewerCounts.acquired);
    expect(pod.viewerCounts.acquired).toBe(1);
  });
});

describe("the pod viewer and reduced motion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    vi.restoreAllMocks();
  });

  function animatedOriginal(get?: () => Promise<ReturnType<typeof asset>>) {
    const files = pngFiles(1);
    files.set(contentUrl(1), { bytes: loopingGif() });
    const pod = testPod([page([asset(1)])], { files, get });
    serveBlobs(pod);
    return pod;
  }

  it("keeps the playback choice when a delayed description refresh returns a fresh address", async () => {
    reducedMotion(true);
    let finish!: (value: ReturnType<typeof asset>) => void;
    const detail = new Promise<ReturnType<typeof asset>>((resolve) => { finish = resolve; });
    mount(animatedOriginal(() => detail));
    const { dialog } = await openItem("Item 1");
    const toggle = await within(dialog).findByRole("button", { name: "Play animation" });
    fireEvent.click(toggle);
    await waitFor(() => expect(dialog.querySelector("img")).not.toBeNull());
    await act(async () => finish(asset(1, { description: "Updated description" })));
    expect(within(dialog).getByText("Updated description")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(dialog.querySelector("img")).not.toBeNull();
  });

  it("plays by default without reduced motion and lets the person pause and resume", async () => {
    reducedMotion(false);
    mount(animatedOriginal());
    const { dialog } = await openItem("Item 1");
    const toggle = await within(dialog).findByRole("button", { name: "Play animation", pressed: true });
    expect(within(dialog).getByRole("button", { name: "Play animation", description: "" })).toBe(toggle);
    expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
    expect(toggle.textContent).toContain("On");
    expect(toggle.querySelector(".lucide-play")).not.toBeNull();
    toggle.focus();
    fireEvent.click(toggle);
    await waitFor(() => expect(within(dialog).getByText("Animation paused")).toBeTruthy());
    expect(dialog.querySelector("img")).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toContain("Off");
    expect(toggle.querySelector(".lucide-play")).not.toBeNull();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });

  it("with reduced motion, holds an animation it cannot freeze back and plays it only through the toggle", async () => {
    reducedMotion(true);
    mount(animatedOriginal());
    const { dialog } = await openItem("Item 1");
    const toggle = await within(dialog).findByRole("button", { name: "Play animation" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(dialog.querySelector("img")).toBeNull();
    expect(within(dialog).getByTestId("pod-viewer-placeholder").textContent).toContain("Animated; not played because reduced motion is on");
    fireEvent.click(toggle);
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    expect(within(dialog).getByRole("button", { name: "Play animation" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Play animation" }));
    await waitFor(() => expect(dialog.querySelector("img")).toBeNull());
    expect(within(dialog).getByRole("button", { name: "Play animation" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("with reduced motion, shows an animation's first frame where it can be drawn, says why, and offers the toggle", async () => {
    reducedMotion(true);
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: async () => undefined });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({ drawImage: () => undefined })) as never);
    vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: () => undefined }));
    mount(animatedOriginal());
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("canvas[data-pod-still-frame]")).not.toBeNull());
    expect(dialog.querySelector("img")).toBeNull();
    const toggle = within(dialog).getByRole("button", { name: "Play animation", description: "Showing the first frame because reduced motion is on" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(dialog.querySelector("img")).not.toBeNull());
    expect(dialog.querySelector("canvas")).toBeNull();
  });

  it.each([true, false])("shows a still picture with no toggle when reduced motion is %s", async (reduce) => {
    reducedMotion(reduce);
    const files = pngFiles(1);
    files.set(contentUrl(1), { bytes: stillPng(1) });
    const pod = testPod([page([asset(1)])], { files });
    serveBlobs(pod);
    mount(pod);
    const { dialog } = await openItem("Item 1");
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
    expect(within(dialog).queryByRole("button", { name: "Play animation" })).toBeNull();
  });

  it("with reduced motion, says a picture whose bytes could not be decided may be animated, and offers the toggle", async () => {
    reducedMotion(true);
    // A PNG cut off before its image data: neither still nor animated can be told.
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    serveBlobs(pod);
    mount(pod);
    const { dialog } = await openItem("Item 1");
    const toggle = await within(dialog).findByRole("button", { name: "Play animation" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const placeholder = within(dialog).getByTestId("pod-viewer-placeholder");
    expect(placeholder.textContent).toContain("Not shown because reduced motion is on and it may be animated");
    expect(placeholder.textContent).not.toContain("Animated;");
  });
});
