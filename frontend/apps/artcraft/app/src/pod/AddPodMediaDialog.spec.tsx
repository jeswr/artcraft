// AUTHORED-BY Claude Opus 5.6
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { HostedRelay, ImportOptions } from "@storyteller/pod-relay";
import type { ExternalMediaTarget } from "@storyteller/ui-moodboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@storyteller/ui-toaster", () => ({ toast }));
vi.mock("@storyteller/ui-moodboard", () => ({}));

import { ADD_TEXT, AddPodMediaDialog } from "./AddPodMediaDialog";

const targets = ["Fox", "Heron"].map((name) => ({ kind: "image", name }) as unknown as ExternalMediaTarget);
let release: () => void;
let sent: string[];
const added = vi.fn();
const onClose = vi.fn();
const relay = {
  import: async (asset: { name: string }, { confirm, onStage, signal }: ImportOptions) => {
    if (!(await confirm({ kind: "image", size: 2048, contentType: "image/png", name: asset.name }))) return { ok: false, error: "declined" };
    onStage?.("uploading");
    sent.push(asset.name);
    await new Promise<void>((resolve) => (release = resolve));
    return signal?.aborted ? { ok: false, error: "upload-may-finish" } : { ok: true, value: { mediaToken: asset.name, url: "u" } };
  },
} as unknown as HostedRelay;
const show = () =>
  render(<AddPodMediaDialog targets={targets} openRelay={async () => relay} added={added} onClose={onClose}
    asset={async (t) => ({ ok: true, value: t as never, library: {} as never })} />);

beforeEach(() => {
  sent = [];
  vi.clearAllMocks();
});
afterEach(cleanup);

describe("AddPodMediaDialog", () => {
  it("says what is sent and where before anything is, and closes with one line when all is added", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Upload 2 files" }));
    await waitFor(() => expect(sent).toEqual(["Fox"]));
    release();
    await waitFor(() => expect(sent).toEqual(["Fox", "Heron"]));
    release();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("2 files added to your ArtCraft library.");
  });

  it("names every file, its type and size, and sends nothing on Cancel", async () => {
    show();
    await screen.findByText(ADD_TEXT.body);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["FoxImage, image/png, 2.0 KiB", "HeronImage, image/png, 2.0 KiB"]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([]);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("stopped during an upload, stays open and says that file may still arrive", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Upload 2 files" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(sent).toEqual(["Fox"]));
    release();
    expect(await screen.findByText(/may still arrive/)).toBeTruthy();
    expect(sent).toEqual(["Fox"]);
    expect(added).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
