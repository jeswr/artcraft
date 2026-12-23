// AUTHORED-BY Claude Opus 5.6
// @vitest-environment jsdom
//
// A pasted web address becomes a link; one with a user name or password does
// not, because the secret would travel with the board and its pod copy
// (closing review at 7b9389a, finding 6).
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MoodboardAdapter } from "../adapter";
import { useBoardLibraryStore } from "./BoardLibraryStore";
import { useBoardItemEntry } from "./useBoardItemEntry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const adapter = {} as MoodboardAdapter;
const Entry = () => <>{useBoardItemEntry(adapter, true).modals}</>;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null, selectedItemIds: new Set() });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<Entry />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const paste = (text: string): Event => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { items: [], getData: () => text } });
  act(() => void window.dispatchEvent(event));
  return event;
};
const links = () =>
  Object.values(useBoardLibraryStore.getState().boards).flatMap((b) =>
    Object.values(b.items).flatMap((it) => (it.kind === "link" ? [it.url] : [])),
  );

describe("pasting an address into a board", () => {
  it("adds an ordinary address as a link", () => {
    const event = paste("https://example.org/a");
    expect(links()).toEqual(["https://example.org/a"]);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    "https://user:pw@example.org/",
    "https://user@example.org/",
    "https://:pw@example.org/",
    "https://",
    "javascript:alert(1)",
  ])("does not add %s", (text) => {
    const event = paste(text);
    expect(links()).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });
});
