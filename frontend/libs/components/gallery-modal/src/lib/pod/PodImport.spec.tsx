import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { HostedRelay, ImportOptions, ImportPreview, RelayResult, HostedItem } from "@storyteller/pod-relay";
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
    expect(within(question).getByTestId("pod-import-what").textContent).toMatch(/Item 1: Image, image\/png, 2\.0 KiB/);
    // The safe answer has focus, and Escape means no, without closing the viewer.
    expect(document.activeElement).toBe(within(question).getByRole("button", { name: "Cancel" }));
    expect(announced()).toMatch(/ArtCraft's servers/);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(await answer).toBe(false);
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
    expect(within(dialog).getByTestId("pod-import-progress").textContent).toMatch(/Uploading to ArtCraft/);
    expect(announced()).toBe("Uploading to ArtCraft");
    await act(async () => fake.finish({ ok: true, value: { mediaToken: "m_1", url: "https://cdn.example/m_1" } }));
    await waitFor(() => expect(within(dialog).getByTestId("pod-imported").textContent).toBe("In your ArtCraft library"));
    expect(announced()).toMatch(/Added to your ArtCraft library/);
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
    expect(text.textContent).toMatch(/did not accept the file/);
    expect(announced()).toBe(text.textContent);
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeTruthy();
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
});
