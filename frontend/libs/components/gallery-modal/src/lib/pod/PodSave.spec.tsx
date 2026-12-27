// AUTHORED-BY Claude Opus 5.5
import { POD_SAVE_MAX_BYTES, type PodDiskSaver } from "@storyteller/pod-gallery";
import { toast } from "@storyteller/ui-toaster";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { describeSaveError } from "./podMessages";
import { mount } from "./podMount";
import { asset, contentUrl, page, png, pngFiles, testPod } from "./podTestKit";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  toast.remove();
});

const SAVE = "Save to computer";

function saver(answer: Awaited<ReturnType<PodDiskSaver["save"]>> = "saved") {
  const save = vi.fn(async (_file: Parameters<PodDiskSaver["save"]>[0]) => answer);
  return { save, diskSaver: { save } as PodDiskSaver };
}

async function openItem(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
  const dialog = await screen.findByRole("dialog", { name });
  await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/));
  return dialog;
}

function setup(over: Parameters<typeof testPod>[1] = {}, items = [asset(1, { name: "Sunset.jpg", declaredType: "video/mp4" })]) {
  const pod = testPod([page(items)], { files: pngFiles(1), ...over });
  vi.stubGlobal("fetch", pod.fetchSavedBlob);
  return pod;
}

describe("saving a pod item to the computer", () => {
  it("hands the app the file's bytes with a name typed by the sniffed bytes, then says it was saved", async () => {
    const pod = setup();
    const { save, diskSaver } = saver();
    mount(pod, { diskSaver });
    const dialog = await openItem("Sunset.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: SAVE }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-job").textContent).toMatch(/^Saved to your computer\./));
    const file = save.mock.calls[0]![0];
    // Named from the item, typed by what the bytes are (a PNG), not by the name or the declared video type.
    expect(file.suggestedName).toBe("Sunset.png");
    expect(Array.from(file.bytes)).toEqual(Array.from(png(1)));
    // Read from the pod through the save loader, which keeps nothing afterwards.
    expect(pod.reads.filter((url) => url === contentUrl(1)).length).toBeGreaterThan(1);
    expect(pod.saveLoader.stats().entries).toBe(0);
  });

  it("does not report closing the save dialog as an error", async () => {
    const pod = setup();
    const { save, diskSaver } = saver("cancelled");
    mount(pod, { diskSaver });
    const dialog = await openItem("Sunset.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: SAVE }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(dialog).queryByTestId("pod-job")).toBeNull());
    expect(within(dialog).getByRole("button", { name: SAVE }).getAttribute("aria-disabled")).toBeNull();
  });

  it("refuses a file over the cap with a sentence that says nothing was saved", async () => {
    const pod = setup({ save: { maxBytes: 8 } });
    const { save, diskSaver } = saver();
    mount(pod, { diskSaver });
    const dialog = await openItem("Sunset.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: SAVE }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-job").textContent).toMatch(/larger than .*Nothing was saved/));
    expect(save).not.toHaveBeenCalled();
  });

  it("asks the person to sign in to the pod again, and saves nothing, when the session has ended", async () => {
    const pod = setup();
    const { save, diskSaver } = saver();
    mount(pod, { diskSaver });
    const dialog = await openItem("Sunset.jpg");
    pod.session.ended = true;
    pod.storage.read.mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { status: 401 }));
    fireEvent.click(within(dialog).getByRole("button", { name: SAVE }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-job").textContent).toMatch(/^Sign in to your pod again/));
    expect(save).not.toHaveBeenCalled();
  });

  it("does not claim nothing was saved when the app gave no clear answer", async () => {
    const pod = setup();
    const save = vi.fn(async () => {
      throw new Error("ipc");
    });
    mount(pod, { diskSaver: { save } as PodDiskSaver });
    const dialog = await openItem("Sunset.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: SAVE }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-job").textContent).toMatch(/couldn't tell whether the file was saved/));
    expect(within(dialog).getByTestId("pod-job").textContent).not.toMatch(/Nothing was saved/);
  });

  it("is not offered when the app gives no saver", async () => {
    const pod = setup();
    mount(pod);
    const dialog = await openItem("Sunset.jpg");
    expect(within(dialog).queryByRole("button", { name: SAVE })).toBeNull();
  });
});

describe("what a failed save says", () => {
  it("is true whenever the session ended, before or after the read, and says nothing was saved only when that is known", () => {
    expect(describeSaveError("sign-in", POD_SAVE_MAX_BYTES)).toBe("Sign in to your pod again. Nothing was saved.");
    expect(describeSaveError("write-failed", POD_SAVE_MAX_BYTES)).toMatch(/Nothing was saved\.$/);
    expect(describeSaveError("unavailable", POD_SAVE_MAX_BYTES)).toBe("ArtCraft couldn't start this save. Nothing was saved.");
    expect(describeSaveError("write-unconfirmed", POD_SAVE_MAX_BYTES)).not.toMatch(/Nothing was saved/);
  });
});

// A guard, not evidence of a removal: the pod viewer and panel never had a share, link or copy-link
// action. It checks the whole document, so a menu portaled outside the panel is covered too.
describe("hosted-only actions on a pod item", () => {
  it("stay absent: no share, link or copy-link action anywhere in the document, not even turned off", async () => {
    const pod = setup({}, [asset(1)]);
    const { diskSaver } = saver();
    mount(pod, { diskSaver });
    const dialog = await openItem("Item 1");
    const names = Array.from(document.body.querySelectorAll("button, [role=button], [role=menuitem], a")).map((node) => `${node.textContent ?? ""} ${node.getAttribute("aria-label") ?? ""}`);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).not.toMatch(/share|link|copy|public|publish/i);
    // No anchor at all: nothing in the viewer points at a hosted page.
    expect(dialog.querySelector("a")).toBeNull();
  });
});

it("goes on saving while the list is read again", async () => {
  // The library is null during a refresh, and that used to abort the save without a word.
  const pod = setup();
  let answer!: (outcome: "saved") => void;
  const save = vi.fn(() => new Promise<"saved">((resolve) => (answer = resolve)));
  mount(pod, { diskSaver: { save } as unknown as PodDiskSaver });
  fireEvent.click(await screen.findByRole("button", { name: "More actions: Sunset.jpg" }));
  fireEvent.click(screen.getByRole("menuitem", { name: SAVE }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await act(async () => answer("saved"));
  expect(screen.getByTestId("pod-job").textContent).toMatch(/^Saved to your computer\./);
});

describe("saving several pod items", () => {
  const items = [asset(3), asset(2), asset(1)];
  const start = async (answers: Awaited<ReturnType<PodDiskSaver["save"]>>[], folder: "open" | "cancelled" | "failed" = "open") => {
    const save = vi.fn(async (_file: Parameters<PodDiskSaver["save"]>[0]) => answers.shift()!);
    const single = vi.fn(async () => "saved" as const);
    const close = vi.fn(async () => undefined);
    const chooseFolder = vi.fn(async () => folder === "open" ? { save, close } : folder);
    const pod = setup({ files: pngFiles(3) }, items);
    const read = vi.fn(pod.fetchSavedBlob);
    vi.stubGlobal("fetch", read);
    mount(pod, { diskSaver: { save: single, chooseFolder } });
    await screen.findByRole("button", { name: "Item 1" });
    for (const name of ["Item 3", "Item 2", "Item 1"]) fireEvent.click(screen.getByRole("checkbox", { name: `Select ${name}` }));
    const bar = screen.getByRole("group", { name: "Selected items" });
    expect(within(bar).getByText(/one folder.*same name/i)).toBeTruthy();
    const button = within(bar).getByRole("button", { name: SAVE });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(chooseFolder).toHaveBeenCalledTimes(1);
    expect(chooseFolder).toHaveBeenCalledWith(3);
    expect(single).not.toHaveBeenCalled();
    return { save, close, read, single };
  };
  const result = () => screen.getByTestId("pod-job").textContent;

  it("hands them over one after another and says that all are saved", async () => {
    const { save, close, single } = await start(["saved", "saved", "saved"]);
    await waitFor(() => expect(result()).toMatch(/^Saved 3 items to your computer\./));
    expect(close).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(save.mock.calls.map(([file]) => file.suggestedName)).toEqual(["Item 3.png", "Item 2.png", "Item 1.png"]);
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
  });

  it("stops when the person closes a save dialog, and keeps what is not saved ticked", async () => {
    const { save, close } = await start(["saved", "cancelled", "saved"]);
    await waitFor(() => expect(result()).toMatch(/^Stopped\. Saved 1 of 3 items to your computer\. What was not saved is still selected\./));
    expect(close).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
    expect(screen.getByText("2 items selected")).toBeTruthy();
  });

  it("goes on after one that could not be written, and does not count it as saved", async () => {
    const { save, close } = await start(["saved", "failed", "unknown"]);
    await waitFor(() => expect(result()).toMatch(/^Saved 1 of 3 items.*1 could not be saved.*couldn't tell whether 1 of them was saved/));
    expect(save).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("2 items selected")).toBeTruthy();
  });

  it("does not read an original when the folder chooser closes or fails", async () => {
    for (const outcome of ["cancelled", "failed"] as const) {
      const { save, read } = await start([], outcome);
      if (outcome === "cancelled") await waitFor(() => expect(screen.queryByTestId("pod-job")).toBeNull());
      else await waitFor(() => expect(result()).toMatch(/folder.*Nothing was saved/));
      expect(read).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(within(screen.getByRole("group", { name: "Selected items" })).getByText("3 items selected")).toBeTruthy();
      cleanup();
    }
  });

  it("releases the folder and says how many were saved if the gallery closes midway", async () => {
    const notice = vi.spyOn(toast, "error").mockReturnValue("notice");
    let finish!: (answer: "failed") => void;
    const save = vi.fn()
      .mockResolvedValueOnce("saved")
      .mockImplementationOnce(() => new Promise<"failed">((resolve) => { finish = resolve; }));
    const close = vi.fn(async () => undefined);
    const panel = mount(setup({ files: pngFiles(3) }, items), {
      diskSaver: { save: vi.fn(), chooseFolder: async () => ({ save, close }) },
    });
    for (const name of ["Item 3", "Item 2", "Item 1"]) fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));
    fireEvent.click(screen.getByRole("button", { name: SAVE }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    panel.unmount();
    await act(async () => finish("failed"));
    expect(close).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/Saved 1 of 3 items.*1 could not be saved/), expect.objectContaining({ position: "bottom-left" }));
    const message = notice.mock.calls[0]?.[0];
    assert.isString(message);
    expect(message).not.toMatch(/selected/);
  });

  it("continues after a write failure, leaves just that item selected and unticks it when retried", async () => {
    const { save, single, close } = await start(["saved", "failed", "saved"]);
    await waitFor(() => expect(result()).toMatch(/Saved 2 of 3 items.*1 could not be saved.*still selected/));
    expect(save).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByRole("checkbox", { name: "Select Item 2" }).getAttribute("aria-checked")).toBe("true");
    const bar = screen.getByRole("group", { name: "Selected items" });
    expect(within(bar).getByText("1 item selected")).toBeTruthy();
    const retry = within(bar).getByRole("button", { name: SAVE });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull());
    expect(single).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Item 2" }));
  });

  it("keeps the save counts but stops announcing a selection after Deselect all", async () => {
    await start(["saved", "failed", "saved"]);
    const announced = () => screen.getByTestId("pod-announcement").textContent;
    await waitFor(() => expect(announced()).toMatch(/still selected/));
    fireEvent.click(screen.getByRole("button", { name: "Deselect all" }));
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
    for (const message of [result(), announced()]) {
      expect(message).toMatch(/Saved 2 of 3 items.*1 could not be saved/);
      expect(message).not.toMatch(/still selected/);
    }
  });

  it("does not promise a selection the artist has already cleared while the folder was open", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const save = vi.fn().mockResolvedValueOnce("saved").mockResolvedValueOnce("failed");
    const chooseFolder = async () => {
      await pending;
      return { save, close: async () => undefined };
    };
    mount(setup({ files: pngFiles(3) }, items), { diskSaver: { save: vi.fn(), chooseFolder } });
    for (const name of ["Item 2", "Item 1"]) fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));
    fireEvent.click(screen.getByRole("button", { name: SAVE }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(result()).toMatch(/Saved 1 of 2 items.*1 could not be saved/));
    expect(result()).not.toMatch(/still selected/);
  });
});
