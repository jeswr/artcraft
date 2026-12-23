// AUTHORED-BY Claude Opus 5.6
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { describeFiltered, filterAssets } from "./podFilter";
import { mount } from "./podMount";
import { asset, page, pngFiles, testPod } from "./podTestKit";

afterEach(cleanup);

const boat = asset(1, { name: "Boat.png", prompt: "A red boat at dawn" });
const tower = asset(2, { name: "Tower.mp4", kind: "video" });
const nameless = asset(3, { name: null, prompt: "a tower, red bricks" });

describe("filtering the pod's items", () => {
  it("matches every word typed in the name or the prompt, whatever the case", () => {
    const all = [boat, tower, nameless];
    const find = (text: string) => filterAssets(all, null, "all", text);
    expect(find("RED")).toEqual([boat, nameless]);
    expect(find("tower")).toEqual([tower, nameless]);
    expect(find("red  tower")).toEqual([nameless]);
    expect(find("  ")).toBe(all);
    expect(filterAssets(all, null, "video", "tower")).toEqual([tower]);
    expect(filterAssets(all, ["image"], "all", "")).toEqual([boat, nameless]);
  });

  it("never presents a half-searched library as fully searched", () => {
    expect(describeFiltered({ matches: 1, checked: 40, hasMore: false, loading: false })).toBe("1 match");
    expect(describeFiltered({ matches: 2, checked: 40, hasMore: true, loading: false })).toBe("2 matches in the 40 items loaded so far");
    expect(describeFiltered({ matches: 0, checked: 1, hasMore: true, loading: true })).toBe("0 matches so far; searching (1 item checked)");
  });

  it("keeps loading until the match on a later page is found", async () => {
    const pod = testPod([page([asset(4)], "next"), page([asset(5)], "last"), page([boat])], { files: pngFiles(5) });
    mount(pod);
    await screen.findByRole("button", { name: "Item 4" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search names and prompts" }), { target: { value: "dawn" } });
    await screen.findByRole("button", { name: "Boat.png" });
    expect(screen.queryByRole("button", { name: "Item 4" })).toBeNull();
    await waitFor(() => expect(screen.getByTestId("pod-filter-status").textContent).toBe("1 match"));
  });

  it("asks before it reads a whole large library for a search that finds nothing", async () => {
    // Used to request every item in the library for one mistyped word.
    const pages = Array.from({ length: 30 }, (_, p) => page(Array.from({ length: 50 }, (_, i) => asset(100 + p * 50 + i)), p < 29 ? `page-${p}` : null));
    const pod = testPod(pages, { files: pngFiles(1) });
    mount(pod);
    await screen.findByRole("button", { name: "Item 100" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search names and prompts" }), { target: { value: "zzz" } });
    const more = await screen.findByRole("button", { name: "Keep searching" });
    expect(screen.getByTestId("pod-filter-status").textContent).toBe("0 matches in the 550 items loaded so far");
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByTestId("pod-filter-status").textContent).toBe("0 matches in the 1050 items loaded so far"));
    fireEvent.click(await screen.findByRole("button", { name: "Keep searching" }));
    await waitFor(() => expect(screen.getByTestId("pod-filter-status").textContent).toBe("0 matches"));
    expect(screen.queryByRole("button", { name: "Keep searching" })).toBeNull();
  });

  it("keeps the keyboard's place when a search with matches goes on", async () => {
    const pages = Array.from({ length: 30 }, (_, p) => page(Array.from({ length: 50 }, (_, i) => asset(100 + p * 50 + i, p === 0 && i === 0 ? { name: "zzz" } : {})), p < 29 ? `page-${p}` : null));
    mount(testPod(pages, { files: pngFiles(1) }));
    await screen.findByRole("button", { name: "zzz" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search names and prompts" }), { target: { value: "zzz" } });
    const more = await screen.findByRole("button", { name: "Keep searching" });
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByTestId("pod-filter-status").textContent).toBe("1 match in the 1050 items loaded so far"));
    expect(document.activeElement).toBe(screen.getByTestId("pod-filter-status"));
  });

  it("filters by kind, and says plainly when nothing matches", async () => {
    mount(testPod([page([boat, tower])], { files: pngFiles(2) }));
    await screen.findByRole("button", { name: "Boat.png" });
    const kinds = within(screen.getByRole("group", { name: "Show" }));
    expect(kinds.getAllByRole("button").map((node) => node.textContent)).toEqual(["All", "Images", "Videos", "3D", "Audio"]);
    fireEvent.click(kinds.getByRole("button", { name: "Videos" }));
    expect(screen.queryByRole("button", { name: "Boat.png" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tower.mp4" })).toBeTruthy();
    fireEvent.click(kinds.getByRole("button", { name: "Audio" }));
    expect(screen.getAllByText("Nothing matches").length).toBeGreaterThan(0);
  });
});
