// AUTHORED-BY Claude Opus 5.6
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PodDeleteOutcome } from "@storyteller/pod-gallery";
import type { HostedItem, RelayResult } from "@storyteller/pod-relay";
import { ActionReminderModal, actionReminderProps, isActionReminderOpen } from "@storyteller/ui-action-reminder-modal";
import { useEffect, useReducer } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "./podMount";
import { asset, fakeRelay, page, pngFiles, testPod } from "./podTestKit";

afterEach(() => {
  isActionReminderOpen.value = false;
  cleanup();
});

/** The app's one confirm dialog, as its root draws it. */
function Reminder() {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => isActionReminderOpen.subscribe(() => redraw()), []);
  const props = actionReminderProps.value;
  return props && isActionReminderOpen.value ? <ActionReminderModal isOpen {...props} /> : null;
}

const ADD = "Add to ArtCraft library";
const pod = (count = 1) => testPod([page(Array.from({ length: count }, (_, i) => asset(count - i)))], { files: pngFiles(count) });

async function openItem(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name });
}
const announced = () => screen.getByTestId("pod-announcement").textContent;
const line = () => screen.getByTestId("pod-job").textContent;

/** An answer the test gives when it likes. */
function held() {
  let give!: (result: RelayResult<HostedItem>) => void;
  const result = new Promise<RelayResult<HostedItem>>((resolve) => (give = resolve));
  return { answer: () => result, give };
}

describe("using a pod item in ArtCraft", () => {
  it("offers only what works for the item's kind", async () => {
    const handlers = { onEditClicked: vi.fn(), onTurnIntoVideoClicked: vi.fn(), onRemoveBackgroundClicked: vi.fn(), onMake3DObjectClicked: vi.fn(), onMake3DWorldClicked: vi.fn() };
    const items = [asset(3), asset(2, { kind: "video", declaredType: "video/mp4", thumbnail: null }), asset(1, { kind: "model3d", thumbnail: null })];
    mount(testPod([page(items)], { files: pngFiles(3) }), { relay: fakeRelay().relay, handlers });
    const menuOf = async (name: string) => {
      fireEvent.click(await screen.findByRole("button", { name: `More actions: ${name}` }));
      const names = screen.getAllByRole("menuitem").map((node) => node.textContent);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      return names;
    };
    expect(await menuOf("Item 3")).toEqual(["View image", "Edit image", "Make video", "Remove background", "Make 3D object", "Make 3D world", ADD]);
    expect(await menuOf("Item 2")).toEqual(["View video", ADD]);
    // ArtCraft takes no 3D upload yet: nothing that would need one.
    expect(await menuOf("Item 1")).toEqual(["View 3D"]);
  });

  it("offers nothing that needs an upload when no relay is provided", async () => {
    mount(pod(), { handlers: { onEditClicked: vi.fn() } });
    const dialog = await openItem("Item 1");
    expect(within(dialog).queryByRole("button", { name: /Edit image|Add to ArtCraft/ })).toBeNull();
    expect(within(dialog).queryByText(/Uploads a copy/)).toBeNull();
  });

  it("says beside the action that it uploads, uploads on the press, then goes where the ArtCraft library's item would go", async () => {
    const fake = fakeRelay();
    const onEditClicked = vi.fn();
    const onImported = vi.fn();
    mount(pod(), { relay: fake.relay, handlers: { onEditClicked }, onImported });
    const dialog = await openItem("Item 1");
    const edit = within(dialog).getByRole("button", { name: "Edit image" });
    expect(document.getElementById(edit.getAttribute("aria-describedby")!)?.textContent).toMatch(/Uploads a copy, with its name, to your ArtCraft library/);
    expect(fake.imports).toHaveLength(0);
    fireEvent.click(edit);
    await waitFor(() => expect(onEditClicked).toHaveBeenCalledWith("https://cdn.example/m_1", "m_1"));
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("does the same from the tile's menu, opened with a right click", async () => {
    const fake = fakeRelay({ already: true });
    const onTurnIntoVideoClicked = vi.fn();
    const onImported = vi.fn();
    mount(pod(), { relay: fake.relay, handlers: { onTurnIntoVideoClicked }, onImported });
    fireEvent.contextMenu(await screen.findByRole("button", { name: "Item 1" }), { clientX: 20, clientY: 20 });
    expect(within(screen.getByRole("menu")).getByText(/Uploads a copy/)).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Make video" }));
    await waitFor(() => expect(onTurnIntoVideoClicked).toHaveBeenCalledWith("https://cdn.example/m_1", "m_1"));
    // It was in the ArtCraft library already: nothing new to show there.
    expect(onImported).not.toHaveBeenCalled();
  });

  it("does not hand on a file that is not the kind its description says", async () => {
    const onEditClicked = vi.fn();
    const fake = fakeRelay({ answer: () => ({ ok: true, value: { mediaToken: "m_9", url: "https://cdn.example/m_9", kind: "video" } }) });
    mount(pod(), { relay: fake.relay, handlers: { onEditClicked } });
    fireEvent.click(within(await openItem("Item 1")).getByRole("button", { name: "Edit image" }));
    await waitFor(() => expect(line()).toMatch(/not what its pod entry says/));
    expect(onEditClicked).not.toHaveBeenCalled();
  });
});

describe("adding a pod item to the ArtCraft library", () => {
  it("shows and speaks progress, then says where the item is, and keeps focus on the button pressed", async () => {
    const wait = held();
    const fake = fakeRelay({ answer: wait.answer });
    const onImported = vi.fn();
    mount(pod(), { relay: fake.relay, onImported });
    const add = within(await openItem("Item 1")).getByRole("button", { name: ADD });
    add.focus();
    fireEvent.click(add);
    await waitFor(() => expect(fake.imports).toHaveLength(1));
    // Not "uploading" until something is sent (review N8).
    expect(announced()).toBe("Reading from your pod");
    act(() => fake.imports[0]!.options.onStage?.("uploading"));
    expect(announced()).toBe("Uploading to ArtCraft");
    expect(add.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(add);
    expect(fake.imports).toHaveLength(1);
    await act(async () => wait.give({ ok: true, value: { mediaToken: "m_1", url: "https://cdn.example/m_1", kind: "image" } }));
    // Uploads are hidden from the gallery's default view: the text says where it is (review R8-2).
    expect(line()).toMatch(/Added to your ArtCraft library.*"Uploaded".*"Show uploads"/);
    expect(announced()).toMatch(/Added to your ArtCraft library/);
    expect(document.activeElement).toBe(add);
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("does not say Added when nothing was sent from here (review N8)", async () => {
    const onImported = vi.fn();
    mount(pod(), { relay: fakeRelay({ already: true }).relay, onImported });
    fireEvent.click(within(await openItem("Item 1")).getByRole("button", { name: ADD }));
    await waitFor(() => expect(line()).toMatch(/Already in your ArtCraft library\. Nothing was uploaded/));
    expect(announced()).not.toMatch(/Added/);
    expect(onImported).not.toHaveBeenCalled();
  });

  it("says a failure in a closed sentence, and the same button tries again (webview R8-4)", async () => {
    const fake = fakeRelay({ answer: () => ({ ok: false, error: "upload-failed" }) });
    mount(pod(), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: ADD }));
    await waitFor(() => expect(line()).toMatch(/did not confirm the upload/));
    expect(announced()).toMatch(/did not confirm the upload/);
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: ADD }));
    await waitFor(() => expect(fake.imports).toHaveLength(2));
  });

  it("goes on when the viewer is closed, and says what came of it in the gallery", async () => {
    const wait = held();
    const fake = fakeRelay({ answer: wait.answer });
    mount(pod(), { relay: fake.relay });
    fireEvent.click(within(await openItem("Item 1")).getByRole("button", { name: ADD }));
    await waitFor(() => expect(fake.imports).toHaveLength(1));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.imports[0]!.options.signal!.aborted).toBe(false);
    act(() => fake.imports[0]!.options.onStage?.("uploading"));
    await act(async () => wait.give({ ok: true, value: { mediaToken: "m_1", url: "https://cdn.example/m_1", kind: "image" } }));
    expect(line()).toMatch(/Added to your ArtCraft library/);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("pod-job")).toBeNull();
  });

  it("says what the relay says when a cancelled upload may still arrive", async () => {
    const wait = held();
    const fake = fakeRelay({ answer: wait.answer });
    mount(pod(), { relay: fake.relay });
    const dialog = await openItem("Item 1");
    fireEvent.click(within(dialog).getByRole("button", { name: ADD }));
    await waitFor(() => expect(fake.imports).toHaveLength(1));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fake.imports[0]!.options.signal!.aborted).toBe(true);
    await act(async () => wait.give({ ok: false, error: "upload-may-finish" }));
    expect(line()).toMatch(/may still arrive/);
  });

  it("speaks the outcome of an upload that closing the whole gallery ended, through a region on the page (review R4)", async () => {
    const wait = held();
    const fake = fakeRelay({ answer: wait.answer });
    const view = mount(pod(), { relay: fake.relay });
    fireEvent.click(within(await openItem("Item 1")).getByRole("button", { name: ADD }));
    await waitFor(() => expect(fake.imports).toHaveLength(1));
    view.unmount();
    expect(fake.imports[0]!.options.signal!.aborted).toBe(true);
    await act(async () => wait.give({ ok: false, error: "upload-may-finish" }));
    const region = document.getElementById("pod-import-outcome");
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toMatch(/may still arrive/);
  });
});

describe("deleting a pod item", () => {
  const start = async (outcome: PodDeleteOutcome, count = 2) => {
    const deleter = vi.fn(async () => outcome);
    mount(pod(count), { deleter });
    render(<Reminder />);
    const dialog = await openItem(`Item ${count}`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete from pod" }));
    return deleter;
  };

  it("is not offered when nothing can delete safely", async () => {
    mount(pod());
    expect(within(await openItem("Item 1")).queryByRole("button", { name: /Delete/ })).toBeNull();
  });

  it("asks first, says what goes and what stays, and does nothing on Cancel", async () => {
    const deleter = await start("deleted");
    const question = await screen.findByRole("dialog", { name: 'Delete "Item 2" from your pod?' });
    expect(within(question).getByText(/You cannot undo this\. If it is also in your ArtCraft library, it stays there\./)).toBeTruthy();
    expect(question.textContent).toMatch(/only .*copied from this computer/i);
    expect(question.textContent).toMatch(/3D scene copies stay in your pod/i);
    // The rare case is there for who looks for it, and out of the way of everyone else.
    expect(within(question).getByText(/may copy it to your pod again/).closest("details")?.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText(/You cannot undo this/)).toBeNull());
    expect(deleter).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Item 2" })).toBeTruthy();
  });

  it("takes the item out of the list, moves on to the next one, and says which one was deleted", async () => {
    const deleter = await start("deleted");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await screen.findByRole("dialog", { name: "Item 1" });
    expect(deleter).toHaveBeenCalledTimes(1);
    expect(line()).toBe('Deleted "Item 2" from your pod.');
    // Not to a tile behind the open viewer.
    expect(document.activeElement?.closest("[data-pod-tile]") ?? null).toBeNull();
    expect(screen.queryByRole("button", { name: "Item 2" })).toBeNull();
  });

  it.each([
    ["shared", /Another ArtCraft account/],
    ["failed", /Nothing was deleted/],
    ["busy", /still copying/],
  ] as const)("keeps the item when the answer is %s, and says why", async (outcome, words) => {
    await start(outcome);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(line()).toMatch(words));
    expect(screen.getByRole("dialog", { name: "Item 2" })).toBeTruthy();
  });
});

describe("deleting a pod item that mood boards show", () => {
  // The board's picture may be only on the pod: deleting it there used to say nothing of the board.
  const ask = async (boardsShowing: () => Promise<string[]>) => {
    mount(pod(), { deleter: Object.assign(vi.fn(async () => "deleted" as const), { boardsShowing }) });
    render(<Reminder />);
    fireEvent.click(within(await openItem("Item 1")).getByRole("button", { name: "Delete from pod" }));
    return (await screen.findByRole("dialog", { name: /from your pod\?/ })).textContent;
  };

  it("names the board in the question", async () => {
    expect(await ask(async () => ["Autumn"])).toMatch(/It is on your mood board "Autumn", and will be missing from that board when you open it from your pod\./);
  });

  it("says so when the boards could not be looked through", async () => {
    expect(await ask(async () => Promise.reject(new Error("x")))).toMatch(/could not check whether a mood board uses it/);
  });
});

describe("after an action from a tile's menu", () => {
  const remove = async (name: string) => {
    fireEvent.click(await screen.findByRole("button", { name: `More actions: ${name}` }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete from pod" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  };

  it("moves focus to the next item when the one that had it is deleted", async () => {
    mount(pod(2), { deleter: vi.fn(async () => "deleted" as const) });
    render(<Reminder />);
    await remove("Item 2");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Item 1" })));
  });

  it("lets the list speak again once the person looks elsewhere", async () => {
    // The last result used to stay in the live region, so searches and folders were never announced.
    mount(pod(2), { deleter: vi.fn(async () => "deleted" as const) });
    render(<Reminder />);
    await remove("Item 2");
    expect(announced()).toMatch(/Deleted "Item 2"/);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nothing like it" } });
    expect(announced()).not.toMatch(/Deleted/);
    expect(announced()).toMatch(/Nothing matches|0 /);
  });
});

describe("several items of the pod at once", () => {
  const tick = (name: string, how = {}) => fireEvent.click(screen.getByRole("checkbox", { name: `Select ${name}` }), how);
  const bar = () => screen.getByRole("group", { name: "Selected items" });
  const several = async (props: Parameters<typeof mount>[1], count = 4) => {
    const view = mount(pod(count), props);
    render(<Reminder />);
    await screen.findByRole("button", { name: "Item 1" });
    return view;
  };
  const deleter = (outcomes: Record<string, PodDeleteOutcome> = {}) => vi.fn(async (one: { name: string | null }) => outcomes[one.name ?? ""] ?? ("deleted" as const));
  const confirmDelete = async (title: string) => {
    fireEvent.click(within(bar()).getByRole("button", { name: "Delete from pod" }));
    const question = await screen.findByRole("dialog", { name: title });
    fireEvent.click(within(question).getByRole("button", { name: "Delete" }));
    return question;
  };

  it("offers no tick boxes where nothing can be done with several", async () => {
    await several({});
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("ticks with the box, then with a press on the tile, a whole stretch with Shift, and says how many", async () => {
    await several({ deleter: deleter() });
    tick("Item 4");
    expect(announced()).toBe("1 item selected");
    fireEvent.click(screen.getByRole("button", { name: "Item 2" }), { shiftKey: true });
    expect(screen.queryByRole("dialog", { name: "Item 2" })).toBeNull();
    expect(within(bar()).getByText("3 items selected")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Select Item 3" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(bar()).getByRole("button", { name: "Deselect all" }));
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Item 2" }));
    expect(await screen.findByRole("dialog", { name: "Item 2" })).toBeTruthy();
  });

  it("lets go of the ticks on Escape without closing the gallery", async () => {
    const { onClose } = await several({ deleter: deleter() });
    tick("Item 4");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("deletes what is ticked after one question, and nothing else", async () => {
    const remove = deleter();
    await several({ deleter: remove });
    tick("Item 4");
    tick("Item 2");
    await confirmDelete("Delete 2 items from your pod?");
    await waitFor(() => expect(line()).toBe("Deleted 2 items from your pod.Dismiss"));
    expect(remove.mock.calls.map(([one]) => one.name)).toEqual(["Item 4", "Item 2"]);
    expect(screen.queryByRole("group", { name: "Selected items" })).toBeNull();
    expect(screen.getByRole("button", { name: "Item 3" })).toBeTruthy();
    expect(announced()).toBe("Deleted 2 items from your pod.");
  });

  it("never deletes an item that a search hides", async () => {
    const remove = deleter();
    await several({ deleter: remove });
    tick("Item 4");
    tick("Item 2");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Item 2" } });
    await confirmDelete('Delete "Item 2" from your pod?');
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(remove.mock.calls[0]![0].name).toBe("Item 2");
  });

  it("says what was not deleted and why, and keeps it ticked", async () => {
    await several({ deleter: deleter({ "Item 3": "shared", "Item 2": "failed" }) });
    for (const name of ["Item 4", "Item 3", "Item 2"]) tick(name);
    await confirmDelete("Delete 3 items from your pod?");
    await waitFor(() => expect(line()).toMatch(/^Deleted 1 of 3 items from your pod\. 1 not deleted, because another ArtCraft account.*1 could not be deleted\. What was not deleted is still selected\./));
    expect(within(bar()).getByText("2 items selected")).toBeTruthy();
  });

  it("stops after the one under way when cancelled", async () => {
    let finish!: () => void;
    const remove = vi.fn(() => new Promise<PodDeleteOutcome>((resolve) => (finish = () => resolve("deleted"))));
    await several({ deleter: remove });
    for (const name of ["Item 4", "Item 3", "Item 2"]) tick(name);
    await confirmDelete("Delete 3 items from your pod?");
    await waitFor(() => expect(line()).toMatch(/Deleting 1 of 3/));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => finish());
    expect(line()).toMatch(/^Stopped\. Deleted 1 of 3 items/);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(within(bar()).getByText("2 items selected")).toBeTruthy();
  });

  it("finishes what was asked when the gallery is closed, and says how it ended on the page", async () => {
    const waiting: (() => void)[] = [];
    const remove = vi.fn(() => new Promise<PodDeleteOutcome>((resolve) => waiting.push(() => resolve("deleted"))));
    const view = await several({ deleter: remove });
    tick("Item 4");
    tick("Item 3");
    await confirmDelete("Delete 2 items from your pod?");
    await waitFor(() => expect(waiting).toHaveLength(1));
    view.unmount();
    await act(async () => waiting[0]!());
    await act(async () => waiting[1]!());
    expect(document.getElementById("pod-import-outcome")?.textContent).toBe("Deleted 2 items from your pod.");
  });

  it("names the boards of all of them once", async () => {
    await several({ deleter: Object.assign(deleter(), { boardsShowing: async () => ["Autumn"] }) });
    tick("Item 4");
    tick("Item 3");
    fireEvent.click(within(bar()).getByRole("button", { name: "Delete from pod" }));
    expect((await screen.findByRole("dialog", { name: "Delete 2 items from your pod?" })).textContent).toMatch(/Some are on your mood board "Autumn"/);
  });
});
