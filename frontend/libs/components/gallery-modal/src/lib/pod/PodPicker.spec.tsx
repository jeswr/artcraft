// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GalleryItem } from "../gallery-modal";
import { mount } from "./podMount";
import type { PodPicker } from "./PodPicker";
import { asset, fakeRelay, page, pngFiles, testPod } from "./podTestKit";

afterEach(cleanup);

const hostedItem = (id: string): GalleryItem => ({ id, label: id, thumbnail: null, fullImage: `https://cdn.example/${id}`, createdAt: "2026-06-01T10:00:00.000Z", mediaClass: "image" });

function picker(over: Partial<PodPicker> = {}) {
  const onUse = vi.fn();
  const clearHosted = vi.fn();
  return { onUse, clearHosted, picker: { kinds: ["image"], maxSelections: 2, hosted: [], clearHosted, disabledIds: [], busy: false, onUse, ...over } as PodPicker };
}
const three = () => testPod([page([asset(3), asset(2), asset(1)])], { files: pngFiles(3) });
const tile = (name: string) => screen.findByRole("button", { name });
const use = () => screen.getByRole("button", { name: "Upload and use" });
const line = () => screen.getByTestId("pod-picker-line").textContent;
const ids = (onUse: ReturnType<typeof vi.fn>) => (onUse.mock.calls[0]![0] as GalleryItem[]).map((item) => item.id);

describe("My pod in a picker", () => {
  it("picks tiles within the picker's limit, says it uploads, and hands over the hosted items in the order picked", async () => {
    const fake = fakeRelay();
    const { onUse, picker: props } = picker();
    mount(three(), { relay: fake.relay, picker: props });
    expect(line()).toMatch(/Uploads a copy, with its name, to your ArtCraft library/);
    fireEvent.click(await tile("Item 1"));
    fireEvent.click(await tile("Item 3"));
    expect((await tile("Item 1")).getAttribute("aria-pressed")).toBe("true");
    // Both places are taken: a third press does nothing.
    fireEvent.click(await tile("Item 2"));
    expect((await tile("Item 2")).getAttribute("aria-pressed")).toBe("false");
    expect((await tile("Item 2")).getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.imports).toHaveLength(0);
    fireEvent.click(use());
    await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1));
    expect(ids(onUse)).toEqual(["m_1", "m_3"]);
    // The press said it uploads: the relay is told yes, and nothing else asks.
    expect(await fake.imports[0]!.options.confirm({ kind: "image", size: 1, contentType: "image/png", name: null })).toBe(true);
  });

  it("replaces the choice, also one made in the ArtCraft library, when the picker takes one item", async () => {
    const { clearHosted, picker: props } = picker({ maxSelections: 1, hosted: [hostedItem("m_h")] });
    mount(three(), { relay: fakeRelay().relay, picker: props });
    fireEvent.click(await tile("Item 1"));
    expect(clearHosted).toHaveBeenCalledTimes(1);
    fireEvent.click(await tile("Item 2"));
    expect((await tile("Item 1")).getAttribute("aria-pressed")).toBe("false");
    expect((await tile("Item 2")).getAttribute("aria-pressed")).toBe("true");
  });

  it("counts and hands over what is picked in the ArtCraft library too", async () => {
    const { onUse, picker: props } = picker({ hosted: [hostedItem("m_h")] });
    mount(three(), { relay: fakeRelay().relay, picker: props });
    fireEvent.click(await tile("Item 1"));
    expect(screen.getByText("2/2 selected")).toBeTruthy();
    fireEvent.click(await tile("Item 2"));
    expect(screen.getByText("2/2 selected")).toBeTruthy();
    fireEvent.click(use());
    await waitFor(() => expect(onUse).toHaveBeenCalled());
    expect(ids(onUse)).toEqual(["m_h", "m_1"]);
  });

  it("says which items failed, and lets the person go on with the rest", async () => {
    const fake = fakeRelay({ answer: (item) => (item.name === "Item 2" ? { ok: false, error: "too-large" } : null) });
    const { onUse, picker: props } = picker();
    mount(three(), { relay: fake.relay, picker: props });
    fireEvent.click(await tile("Item 1"));
    fireEvent.click(await tile("Item 2"));
    fireEvent.click(use());
    await waitFor(() => expect(line()).toMatch(/1 of 2: The file is too large/));
    // Nothing is handed over short without the person saying so.
    expect(onUse).not.toHaveBeenCalled();
    expect(screen.getByTestId("pod-announcement").textContent).toMatch(/too large/);
    fireEvent.click(screen.getByRole("button", { name: "Use 1 without the rest" }));
    expect(ids(onUse)).toEqual(["m_1"]);
  });

  it("can be cancelled, and then hands over nothing", async () => {
    let stop!: () => void;
    const fake = fakeRelay({ answer: (_item, options) => new Promise((resolve) => (stop = () => resolve({ ok: false, error: options.signal!.aborted ? "aborted" : "unexpected" }))) });
    const { onUse, picker: props } = picker();
    mount(three(), { relay: fake.relay, picker: props });
    fireEvent.click(await tile("Item 1"));
    fireEvent.click(use());
    await waitFor(() => expect(fake.imports).toHaveLength(1));
    expect(line()).toMatch(/Reading from your pod/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => stop());
    expect(line()).toBe("Cancelled. Nothing was uploaded.");
    expect(onUse).not.toHaveBeenCalled();
  });

  it("does not hand over an item the destination already has, nor a file of a kind it cannot take", async () => {
    const fake = fakeRelay({ answer: (item) => (item.name === "Item 2" ? { ok: true, value: { mediaToken: "m_2", url: "https://cdn.example/m_2", kind: "video" } } : null) });
    const { onUse, picker: props } = picker({ disabledIds: ["m_1"] });
    mount(three(), { relay: fake.relay, picker: props });
    fireEvent.click(await tile("Item 1"));
    fireEvent.click(await tile("Item 2"));
    fireEvent.click(use());
    await waitFor(() => expect(line()).toMatch(/1 item already added\. 1 item of a type that can't be used here\./));
    expect(screen.queryByRole("button", { name: /without the rest/ })).toBeNull();
    expect(onUse).not.toHaveBeenCalled();
  });

  it("offers no menu and no viewer: a press picks", async () => {
    mount(three(), { relay: fakeRelay().relay, picker: picker().picker });
    fireEvent.contextMenu(await tile("Item 1"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: /More actions/ })).toBeNull();
  });
});

it("keeps the choice as it was while it uploads: what is handed over is what is shown", async () => {
  const gives: (() => void)[] = [];
  const fake = fakeRelay({ answer: (item) => new Promise((resolve) => gives.push(() => resolve({ ok: true, value: { mediaToken: `m_${item.name!.slice(-1)}`, url: "https://cdn.example/x", kind: "image" } }))) });
  const { onUse, picker: props } = picker();
  mount(three(), { relay: fake.relay, picker: props });
  fireEvent.click(await tile("Item 1"));
  fireEvent.click(use());
  await waitFor(() => expect(gives).toHaveLength(1));
  fireEvent.click(await tile("Item 1"));
  fireEvent.click(await tile("Item 3"));
  expect((await tile("Item 1")).getAttribute("aria-pressed")).toBe("true");
  expect((await tile("Item 3")).getAttribute("aria-pressed")).toBe("false");
  expect((await tile("Item 3")).getAttribute("aria-disabled")).toBe("true");
  await act(async () => gives[0]!());
  expect(ids(onUse)).toEqual(["m_1"]);
});
