import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { HostedRelay, ImportOptions, ImportPreview, ImportStage, RelayResult, HostedItem } from "@storyteller/pod-relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "./podMount";
import { asset, page, pngFiles, testPod } from "./podTestKit";

afterEach(cleanup);

const PREVIEW: ImportPreview = { kind: "image", size: 2048, contentType: "image/png", name: "Item 1" };

/** A relay the test drives by hand: the import waits for the test to say how it ends. */
function fakeRelay(options: { imported?: boolean } = {}) {
  const calls: { options: ImportOptions }[] = [];
  let finish!: (result: RelayResult<HostedItem>) => void;
  let confirmed: Promise<boolean> | null = null;
  const relay: HostedRelay = {
    import: vi.fn((_asset, opts: ImportOptions) => {
      calls.push({ options: opts });
      return new Promise<RelayResult<HostedItem>>((resolve) => {
        finish = resolve;
        opts.onStage?.("reading");
      });
    }),
    imported: vi.fn(async () => options.imported === true),
    subscribe: () => () => undefined,
  };
  return {
    relay,
    calls,
    ask: () => {
      confirmed = Promise.resolve(calls[0]!.options.confirm(PREVIEW));
      return confirmed;
    },
    finish: (result: RelayResult<HostedItem>) => finish(result),
    /** The relay moves to `stage`, as the real one reports it. */
    stage: (stage: ImportStage) => calls[0]!.options.onStage?.(stage),
  };
}

async function openItem(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name });
}

const announced = () => screen.getByTestId("pod-announcement").textContent;

describe("adding a pod item to the ArtCraft library", () => {
  it("offers nothing when no relay is provided", async () => {
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }));
    const dialog = await openItem("Item 1");
    expect(within(dialog).queryByRole("button", { name: "Add to ArtCraft library" })).toBeNull();
  });

  it("asks first, saying the file goes to ArtCraft's servers, and uploads nothing until the person says yes", async () => {
    const fake = fakeRelay();
    const onImported = vi.fn();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay, onImported });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    let answer!: Promise<boolean>;
    act(() => {
      answer = fake.ask();
    });
    const question = await within(dialog).findByTestId("pod-import-confirm");
    expect(question.textContent).toMatch(/ArtCraft's servers/);
    expect(within(question).getByTestId("pod-import-what").textContent).toMatch(/Image, image\/png, 2\.0 KiB\. Name sent: Item 1/);
    // The safe answer has focus, and Escape means no, without closing the viewer.
    expect(document.activeElement).toBe(within(question).getByRole("button", { name: "Cancel" }));
    expect(announced()).toMatch(/ArtCraft's servers/);
    // What will be sent is read out with the question.
    expect(question.getAttribute("aria-describedby")).toContain("pod-import-what");
    expect(question.textContent).toMatch(/and the name shown below/);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(await answer).toBe(false);
    // Saying no is not "uploading", and focus stays inside the action.
    expect(announced()).not.toMatch(/Uploading/);
    expect(dialog.contains(document.activeElement) && document.activeElement !== document.body).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onImported).not.toHaveBeenCalled();
  });

  it("goes on after yes: shows progress, announces the result, shows the item as added and refreshes the ArtCraft view", async () => {
    const fake = fakeRelay();
    const onImported = vi.fn();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay, onImported });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    let answer!: Promise<boolean>;
    act(() => {
      answer = fake.ask();
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Upload to ArtCraft" }));
    expect(await answer).toBe(true);
    // Nothing is sent yet (another window may hold the file's lock): not "Uploading" until it is (review N8).
    expect(within(dialog).getByTestId("pod-import-progress").textContent).toMatch(/Getting ready to upload/);
    expect(announced()).not.toMatch(/Uploading/);
    act(() => fake.stage("uploading"));
    expect(within(dialog).getByTestId("pod-import-progress").textContent).toMatch(/Uploading to ArtCraft/);
    expect(announced()).toBe("Uploading to ArtCraft");
    await act(async () => fake.finish({ ok: true, value: { mediaToken: "m_1", url: "https://cdn.example/m_1" } }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-imported").textContent).toBe("In your ArtCraft library"));
    expect(announced()).toMatch(/Added to your ArtCraft library/);
    // Uploads are hidden from the gallery's default view: the text says where it is, not that it shows (review R8-2).
    expect(announced()).toMatch(/Uploaded/);
    expect(announced()).not.toMatch(/now shows/);
    expect(within(dialog).queryByRole("button", { name: "Add to ArtCraft library" })).toBeNull();
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("shows an item that was added before as in the library, with no action to repeat", async () => {
    const fake = fakeRelay({ imported: true });
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    expect((await within(dialog).findByTestId("pod-imported")).textContent).toBe("In your ArtCraft library");
    expect(within(dialog).queryByRole("button", { name: "Add to ArtCraft library" })).toBeNull();
  });

  it("says a failure in a closed sentence, announces it, and lets the person try again", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    await act(async () => fake.finish({ ok: false, error: "upload-failed" }));
    const text = await within(dialog).findByTestId("pod-import-error");
    expect(text.textContent).toMatch(/did not confirm the upload/);
    expect(announced()).toBe(text.textContent);
    // One control starts it again, not two for the same action (webview R8-4).
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.relay.import).toHaveBeenCalledTimes(2));
  });

  it("offers one action, not two, after the person says no (webview R8-4)", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    await act(async () => fake.finish({ ok: false, error: "declined" }));
    expect((await within(dialog).findByTestId("pod-import-error")).textContent).toBe("Nothing was uploaded.");
    expect(within(dialog).getAllByRole("button", { name: /Add to ArtCraft library|Try again/ })).toHaveLength(1);
  });

  it("ends an import that is still running when the viewer is closed", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    const signal = fake.calls[0]!.options.signal!;
    expect(signal.aborted).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(signal.aborted).toBe(true));
  });

  it("keeps focus inside the action as each step replaces the control that was pressed", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    const add = within(dialog).getByRole("button", { name: "Add to ArtCraft library" });
    add.focus();
    fireEvent.click(add);
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    await waitFor(() => expect(within(dialog).getByTestId("pod-import-progress").contains(document.activeElement)).toBe(true));
    await act(async () => fake.finish({ ok: false, error: "upload-failed" }));
    const text = await within(dialog).findByTestId("pod-import-error");
    await waitFor(() => expect(document.activeElement).toBe(text));
  });

  it("says nothing was uploaded when the item was already in the library", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    // The relay found the earlier import and never asked.
    await act(async () => fake.finish({ ok: true, value: { mediaToken: "m_1", url: "https://cdn.example/m_1" } }));
    expect((await within(dialog).findByTestId("pod-import-result")).textContent).toMatch(/Nothing was uploaded/);
    expect(announced()).toMatch(/Nothing was uploaded/);
  });

  it("does not say Added when, after yes, another window's finished import was found and nothing was sent from here (review N8)", async () => {
    const fake = fakeRelay();
    const onImported = vi.fn();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay, onImported });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    let answer!: Promise<boolean>;
    act(() => {
      answer = fake.ask();
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Upload to ArtCraft" }));
    expect(await answer).toBe(true);
    await act(async () => fake.finish({ ok: true, value: { mediaToken: "m_other", url: "https://cdn.example/m_other" } }));
    expect((await within(dialog).findByTestId("pod-import-result")).textContent).toMatch(/Nothing was uploaded/);
    expect(announced()).not.toMatch(/Added/);
    expect(onImported).not.toHaveBeenCalled();
  });

  it("speaks the outcome of an upload that closing the viewer ended, through the panel's live region (review N8)", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    act(() => fake.stage("uploading"));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Item 1" })).toBeNull());
    expect(fake.calls[0]!.options.signal!.aborted).toBe(true);
    await act(async () => fake.finish({ ok: false, error: "upload-may-finish" }));
    await waitFor(() => expect(announced()).toMatch(/may still arrive/));
  });

  it("speaks the outcome of an upload that closing the whole gallery ended, through a region on the page (review R4)", async () => {
    const fake = fakeRelay();
    const view = mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    act(() => fake.stage("uploading"));
    view.unmount();
    expect(fake.calls[0]!.options.signal!.aborted).toBe(true);
    await act(async () => fake.finish({ ok: false, error: "upload-may-finish" }));
    const region = document.getElementById("pod-import-outcome");
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toMatch(/may still arrive/);
  });

  it("says nothing extra when the viewer is closed before anything was sent", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await act(async () => fake.finish({ ok: false, error: "aborted" }));
    expect(announced()).not.toMatch(/Cancelled|uploaded/);
  });

  it("shows what the relay says when a cancelled upload may still arrive", async () => {
    const fake = fakeRelay();
    mount(testPod([page([asset(1)])], { files: pngFiles(1) }), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to ArtCraft library" }));
    await waitFor(() => expect(fake.calls).toHaveLength(1));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel upload" }));
    expect(fake.calls[0]!.options.signal!.aborted).toBe(true);
    await act(async () => fake.finish({ ok: false, error: "upload-may-finish" }));
    expect((await within(dialog).findByTestId("pod-import-error")).textContent).toMatch(/may still arrive/);
  });
});
