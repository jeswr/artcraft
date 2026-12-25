import type { PodFolder, PodFolderRef, PodListPage, PodSourceResult } from "@storyteller/pod-gallery";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "./podMount";
import { asset, page, pngFiles, testPod } from "./podTestKit";

afterEach(cleanup);

const folder = (kind: "year" | "month", name: string): PodFolder => ({ ref: Object.freeze({}) as PodFolderRef, kind, name });
const YEAR = folder("year", "2026");
const JUNE = folder("month", "June");
const MAY = folder("month", "May");

/** A test pod whose library holds one year with two months: June has items 3 and 4, May is empty. */
function folderPod(monthPages: Map<PodFolderRef, PodSourceResult<PodListPage>[]> = new Map([[JUNE.ref, [page([asset(4), asset(3)])]], [MAY.ref, [page([])]]])) {
  const pod = testPod([page([asset(4), asset(3), asset(1)])], { files: pngFiles(4, false) });
  const calls = new Map<PodFolderRef, number>();
  const source = Object.assign(pod.source, {
    folders: vi.fn(async (parent: PodFolderRef | null) => ({ ok: true as const, value: parent === null ? [YEAR] : parent === YEAR.ref ? [JUNE, MAY] : [] })),
    listFolder: vi.fn(async (ref: PodFolderRef, _options: { cursor?: string | null }) => {
      const pages = monthPages.get(ref) ?? [{ ok: false as const, error: "not-found" as const }];
      const index = calls.get(ref) ?? 0;
      calls.set(ref, index + 1);
      return pages[Math.min(index, pages.length - 1)]!;
    }),
  });
  return { ...pod, source };
}

const folderButton = (name: string) => screen.findByRole("button", { name: `${name}, folder` });
const announcement = () => screen.getByTestId("pod-announcement").textContent;

describe("the My pod panel: folders", () => {
  it("opens a year and a month by keyboard, moves focus to the first entry and says where it is", async () => {
    const user = userEvent.setup();
    const pod = folderPod();
    mount(pod);
    await screen.findByRole("button", { name: "Item 1" });
    (await folderButton("2026")).focus();
    await user.keyboard("{Enter}");
    // In the year: its months, focus on the first, and the move is announced.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "June, folder" })));
    expect(announcement()).toMatch(/^2026: 2 folders/);
    expect(screen.queryByRole("button", { name: "Item 1" })).toBeNull();
    await user.keyboard("{Enter}");
    // In the month: only its items, focus on the first tile.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Item 4" })));
    expect(announcement()).toMatch(/^2026, June: 2 items loaded/);
    expect(screen.queryByRole("button", { name: "Item 1" })).toBeNull();
    expect(within(screen.getByRole("navigation", { name: "Folder path" })).getByText("June").getAttribute("aria-current")).toBe("page");
  });

  it("goes back along the path to the library, by keyboard, with focus on what is shown there", async () => {
    const user = userEvent.setup();
    const pod = folderPod();
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByRole("button", { name: "Item 4" });
    const path = screen.getByRole("navigation", { name: "Folder path" });
    within(path).getByRole("button", { name: "2026" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "June, folder" })));
    within(screen.getByRole("navigation", { name: "Folder path" })).getByRole("button", { name: "Library" }).focus();
    await user.keyboard(" ");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "2026, folder" })));
    expect(screen.queryByRole("navigation", { name: "Folder path" })).toBeNull();
    await screen.findByRole("button", { name: "Item 1" });
  });

  it("shows an empty folder as empty, with focus on that state, not the library's first-run text", async () => {
    const user = userEvent.setup();
    mount(folderPod());
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("May"));
    const empty = await screen.findByText("Nothing in this folder");
    await waitFor(() => expect(document.activeElement).toBe(empty.closest("[data-pod-focus-target]")));
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryByText("Nothing in your pod yet")).toBeNull();
    expect(announcement()).toBe("2026, May: Nothing in this folder");
  });

  it("says no viewable items when the folder contains unreadable descriptions", async () => {
    const user = userEvent.setup();
    mount(folderPod(new Map([[JUNE.ref, [page([], null, 1)]]])));
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByText("No viewable items", { selector: "div" });
    expect(screen.getByText("1 file in your pod library can't be shown here.")).toBeTruthy();
    expect(announcement()).toBe("2026, June: No viewable items");
  });

  it("announces zero loaded items while the continuation of an empty first page is pending", async () => {
    const user = userEvent.setup();
    let release!: (next: PodSourceResult<PodListPage>) => void;
    const nextPage = new Promise<PodSourceResult<PodListPage>>((resolve) => {
      release = resolve;
    });
    const pod = folderPod();
    pod.source.listFolder.mockResolvedValueOnce(page([], "june-2")).mockImplementationOnce(() => nextPage);
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByText("Loading more items");
    expect(announcement()).toBe("2026, June: 0 items loaded");

    release(page([asset(9)]));
    await screen.findByRole("button", { name: "Item 9" });
    expect(announcement()).toBe("2026, June: 1 item loaded");
  });

  it.each(["first tile", "Library", "Refresh list"])("respects focus while the next month page loads: %s", async (destination) => {
    const user = userEvent.setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pod = folderPod(new Map([[JUNE.ref, [page([], "june-2", 3), page([asset(9)])]]]));
    const listFolder = pod.source.listFolder.getMockImplementation()!;
    pod.source.listFolder.mockImplementation(async (ref, options) => {
      if (options.cursor === "june-2") await held;
      return listFolder(ref, options);
    });
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    // The first page held nothing showable and more is coming: focus waits on the spinner, not the page.
    await waitFor(() => expect(document.activeElement?.hasAttribute("data-pod-focus-provisional")).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
    const control = destination === "first tile" ? null : screen.getByRole("button", { name: destination });
    control?.focus();
    release();
    const tile = await screen.findByRole("button", { name: "Item 9" });
    await waitFor(() => expect(document.activeElement).toBe(control ?? tile));
  });

  it("offers a focused Retry when the first page has no items and the next page fails", async () => {
    const user = userEvent.setup();
    const pod = folderPod(new Map([[JUNE.ref, [page([], "june-2"), { ok: false, error: "sign-in" }, page([asset(9)])]]]));
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("signed out of your pod");
    expect(screen.queryByText("Loading more items")).toBeNull();
    expect(announcement()).not.toMatch(/Nothing|Loading more/i);
    await waitFor(() => expect(document.activeElement).toBe(alert));
    await user.tab();
    expect(document.activeElement).toBe(within(alert).getByRole("button", { name: "Open Settings" }));
    await user.tab();
    expect(document.activeElement).toBe(within(alert).getByRole("button", { name: "Retry" }));
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Item 9" });
    expect(pod.source.listFolder.mock.calls.map(([, options]) => options.cursor)).toEqual([null, "june-2", "june-2"]);
  });

  it("loads later items after consecutive empty pages with cursors", async () => {
    const user = userEvent.setup();
    const pod = folderPod(new Map([[JUNE.ref, [page([], "june-2"), page([], "june-3"), page([asset(9)])]]]));
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByRole("button", { name: "Item 9" });
    expect(announcement()).toBe("2026, June: 1 item loaded");
    expect(pod.source.listFolder.mock.calls.map(([, options]) => options.cursor)).toEqual([null, "june-2", "june-3"]);
  });

  it("suggests refreshing when a continuation contains only duplicate items", async () => {
    const user = userEvent.setup();
    const pod = folderPod(new Map([[JUNE.ref, [page([asset(9)], "june-2"), page([asset(9)], "june-3")]]]));
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByText(/stopped loading.*refresh list to try again/i, { selector: "div" });
    expect(screen.getAllByRole("button", { name: "Item 9" })).toHaveLength(1);
    expect(pod.source.listFolder.mock.calls.map(([, options]) => options.cursor)).toEqual([null, "june-2"]);
  });

  it.each(["the first page", "a continuation"])("explains a listing loop on %s without offering Retry", async (when) => {
    const user = userEvent.setup();
    const pages: PodSourceResult<PodListPage>[] = [{ ok: false, error: "listing-loop" }];
    if (when === "a continuation") pages.unshift(page([asset(9)], "june-2"));
    const pod = folderPod(new Map([[JUNE.ref, pages]]));
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await screen.findByText(/your pod's listing of this folder repeats itself, so loading stopped/i, { selector: "div" });
    expect(announcement()).toMatch(/^2026, June: .*listing of this folder repeats itself/);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    if (when === "a continuation") expect(screen.getByRole("button", { name: "Item 9" })).toBeTruthy();
    expect(pod.source.listFolder).toHaveBeenCalledTimes(pages.length);
  });

  it("says to sign in again when the session has ended inside a folder, with focus on the message", async () => {
    const user = userEvent.setup();
    mount(folderPod(new Map([[JUNE.ref, [{ ok: false, error: "sign-in" }]]])));
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("signed out of your pod");
    await waitFor(() => expect(document.activeElement).toBe(alert.querySelector("[data-pod-focus-target]")));
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryAllByText(/offline/i)).toHaveLength(0);
  });

  it("pages a folder on its own: the next page of the month, not of the library", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 3 }, (_, index) => asset(index + 1));
    const pod = folderPod(new Map([[JUNE.ref, [page(many, "june-2"), page([asset(9)])]]]));
    mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    // A short first page does not fill the view, so the next one is asked for at once.
    await screen.findByRole("button", { name: "Item 9" });
    expect(pod.source.listFolder.mock.calls.map((call) => call[1].cursor ?? null)).toEqual([null, "june-2"]);
    expect(pod.source.list).toHaveBeenCalledTimes(1);
  });

  it("releases the tiles of a folder it leaves", async () => {
    const user = userEvent.setup();
    const pod = folderPod();
    const { container } = mount(pod);
    await user.click(await folderButton("2026"));
    await user.click(await folderButton("June"));
    await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(2));
    const held = pod.tileCounts.acquired;
    expect(held).toBeGreaterThan(0);
    await user.click(within(screen.getByRole("navigation", { name: "Folder path" })).getByRole("button", { name: "2026" }));
    await folderButton("June");
    await waitFor(() => expect(pod.tileCounts.released).toBe(pod.tileCounts.acquired));
    expect(container.querySelectorAll("[data-pod-tile]")).toHaveLength(0);
  });
});
