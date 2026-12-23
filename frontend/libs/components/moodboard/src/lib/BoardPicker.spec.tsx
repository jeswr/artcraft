// AUTHORED-BY Claude Opus 5.6
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CloudDownloadIcon } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The canvas engine needs a real canvas; the picker does not.
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {} } }));
vi.mock("react-konva", () => ({}));

import { BoardPicker } from "./BoardPicker";
import { useBoardLibraryStore } from "./boards/BoardLibraryStore";

beforeEach(() => useBoardLibraryStore.setState({ boards: {}, boardOrder: [], activeBoardId: null }));
afterEach(cleanup);

describe("BoardPicker", () => {
  it("offers the host's other source with no boards at all, and hands focus back to the switcher", () => {
    const onSelect = vi.fn(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Switch board" })));
    render(<BoardPicker source={{ label: "Open from my pod…", icon: CloudDownloadIcon, onSelect }} />);
    fireEvent.click(screen.getByRole("button", { name: "Switch board" }));
    fireEvent.click(screen.getByRole("button", { name: "Open from my pod…" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "New board" })).toBeNull();
  });

  it("shows no such entry without a source, and closes on Escape before the board's shortcuts", () => {
    const shortcut = vi.fn();
    document.addEventListener("keydown", shortcut);
    try {
      render(<BoardPicker />);
      fireEvent.click(screen.getByRole("button", { name: "Switch board" }));
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Boards", "New board"]);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("button", { name: "New board" })).toBeNull();
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", shortcut);
    }
  });
});
