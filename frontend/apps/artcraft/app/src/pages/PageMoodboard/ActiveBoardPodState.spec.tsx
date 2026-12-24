// AUTHORED-BY Claude Opus 5.5
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The canvas engine needs a real canvas; the line and the stores do not.
vi.mock("konva", () => ({ default: { Util: {}, Node: class {}, Stage: class {} } }));
vi.mock("react-konva", () => ({}));

import { boardGridEntries, buildPodBoardContent, canvasEntries, type ItemState, partitionBoardMedia } from "@storyteller/pod-mirror";
import { type PodMirrorView, PodMirrorViewProvider } from "@storyteller/pod-mirror-ui";
import { useBoardLibraryStore, useMoodboardStore } from "@storyteller/ui-moodboard";
import { ActiveBoardPodState } from "./ActiveBoardPodState";
import { moodboardSource } from "./moodboardBoardSource";

afterEach(cleanup);

const ROOT = "https://pod.example/";
const saved = (n: string): ItemState => ({ kind: "saved", descriptionUrl: `${ROOT}lib/2026/12/${n}`, thumbnail: "none" });

function fakeView(states: Record<string, ItemState>) {
  const listeners = new Set<() => void>();
  const summary = { paused: null };
  const view = {
    stateOf: (token: string) => states[token],
    summary: () => summary,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  } as unknown as PodMirrorView;
  return { view, set: (token: string, state: ItemState) => { states[token] = state; for (const l of listeners) l(); } };
}

function activeBoard() {
  const library = useBoardLibraryStore.getState();
  const id = library.createBoard("Line test");
  useBoardLibraryStore.getState().setActiveBoard(id);
  useBoardLibraryStore.getState().addImageItem(id, { src: "blob:a", mediaId: "m_grid", naturalW: 1, naturalH: 1 });
  useMoodboardStore.setState({ nodes: {}, rootOrder: [] });
  return id;
}

/** The count in the icon's popover, opened once. */
const shown = () => {
  if (!screen.queryByTestId("board-pod-detail")) fireEvent.click(screen.getByTestId("board-pod-state"));
  return /\d+ of \d+/.exec(screen.getByTestId("board-pod-media").textContent ?? "")?.[0];
};

const Line = ({ id }: { id: string }) => {
  const board = useBoardLibraryStore((s) => s.boards[id]);
  return board ? <ActiveBoardPodState board={board} /> : null;
};

describe("ActiveBoardPodState (D4)", () => {
  it("counts the live canvas and follows nodes as they are added, uploaded and removed", () => {
    const id = activeBoard();
    const fake = fakeView({ m_grid: saved("g") });
    render(<PodMirrorViewProvider view={fake.view}><Line id={id} /></PodMirrorViewProvider>);
    expect(shown()).toBe("1 of 1");

    let nodeId = "";
    act(() => {
      nodeId = useMoodboardStore.getState().addImage("blob:n", { x: 0, y: 0 }, 1, 1, null);
    });
    expect(shown()).toBe("1 of 2");
    act(() => useMoodboardStore.getState().updateNode(nodeId, { mediaId: "m_canvas" }));
    act(() => fake.set("m_canvas", saved("c")));
    expect(shown()).toBe("2 of 2");
    // The same picture on the canvas again counts once.
    act(() => {
      useMoodboardStore.getState().addImage("blob:g", { x: 5, y: 5 }, 1, 1, "m_grid");
    });
    expect(shown()).toBe("2 of 2");
    act(() => useMoodboardStore.setState({ nodes: {}, rootOrder: [] }));
    expect(shown()).toBe("1 of 1");
  });

  it("counts the snapshot the copier writes for the active board", async () => {
    const id = activeBoard();
    useMoodboardStore.getState().addImage("blob:n", { x: 0, y: 0 }, 1, 1, "m_canvas");
    useMoodboardStore.getState().addVideo("blob:v", { x: 0, y: 0 }, 1, 1, null);
    useMoodboardStore.getState().addImage("blob:g", { x: 0, y: 0 }, 1, 1, "m_grid");
    const states: Record<string, ItemState> = { m_grid: saved("g"), m_canvas: saved("c") };
    const fake = fakeView(states);
    render(<PodMirrorViewProvider view={fake.view}><Line id={id} /></PodMirrorViewProvider>);

    const source = moodboardSource();
    const board = source.get(id)!;
    const canvas = source.canvasFor(id);
    const built = await buildPodBoardContent(board, canvas, (t) => states[t], ROOT);
    if (!built.ok) throw new Error("refused");
    const { plan } = partitionBoardMedia({ grid: boardGridEntries(board), nodes: canvasEntries(canvas) }, (t) => states[t], ROOT);
    expect(new Set(plan.members)).toEqual(new Set(built.hasPart));
    expect(shown()).toBe(`${plan.mediaSaved} of ${plan.mediaTotal}`);
    expect([plan.mediaSaved, plan.mediaTotal]).toEqual([2, 3]);
  });

  it("offers the pod's version of this board on a conflict", () => {
    const id = activeBoard();
    const conflict = { kind: "failed", reason: "conflict" };
    const summary = { version: 0, paused: null, pendingDeletes: 0, deleteConflicts: [] };
    const boards = { stateOf: () => conflict, summary: () => summary, subscribe: () => () => undefined };
    const take = vi.fn(() => new Promise<never>(() => undefined));
    render(
      <PodMirrorViewProvider view={{ ...fakeView({}).view, boards } as unknown as PodMirrorView}>
        <ActiveBoardPodState board={useBoardLibraryStore.getState().boards[id]!} takePodVersion={take} />
      </PodMirrorViewProvider>,
    );
    fireEvent.click(screen.getByTestId("board-pod-state"));
    fireEvent.click(screen.getByRole("button", { name: "Keep the one in my pod" }));
    expect(take).toHaveBeenCalledWith({ boardId: id }, undefined, expect.any(AbortSignal));
  });
});
