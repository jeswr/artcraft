import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PodGalleryProvider, type PodGalleryAccess, type PodGallerySignedOut } from "@storyteller/pod-gallery";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { galleryModalVisibleViewMode, openMyPod } from "./galleryModalSignals";
import { PodRelayProvider } from "@storyteller/pod-relay";
import { asset, fakeRelay, page, pngFiles, testPod } from "./pod/podTestKit";

// The real panel is loaded; the mock only counts loads, can hold one back, and can make it throw.
const world = vi.hoisted(() => ({ panelLoads: 0, gate: null as Promise<void> | null, explode: false }));
vi.mock("./pod/PodGalleryPanel", async (importOriginal) => {
  world.panelLoads++;
  if (world.gate) await world.gate;
  const real = await importOriginal<typeof import("./pod/PodGalleryPanel")>();
  return { default: (props: Parameters<typeof real.default>[0]) => (world.explode ? Boom() : real.default(props)) };
});
function Boom(): never {
  throw new Error("https://alice.example/secret?token=abc");
}

import { GalleryModal } from "./gallery-modal";

const KEY = "https://alice.example/profile/card#me";

function accessFor(pod: ReturnType<typeof testPod>, sessionKey = KEY): PodGalleryAccess {
  return { sessionKey, open: async () => pod.library };
}

beforeEach(() => {
  world.panelLoads = 0;
  world.gate = null;
  world.explode = false;
  galleryModalVisibleViewMode.value = true;
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  // The ArtCraft library asks the hosted API; nothing here may reach a network.
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  galleryModalVisibleViewMode.value = false;
});

describe("the gallery's source switch", () => {
  it("is absent with no pod connected, and the pod code is never loaded", async () => {
    render(<GalleryModal mode="view" />);
    await act(async () => undefined);
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
    expect(screen.queryByText("My pod")).toBeNull();
    expect(screen.queryByRole("group", { name: "Library source" })).toBeNull();
    expect(world.panelLoads).toBe(0);
  });

  it("is offered in a picker only when what the pod holds can be used there", async () => {
    const pod = testPod([page([])]);
    const picker = (props: Partial<Parameters<typeof GalleryModal>[0]>, options: { relay?: boolean; access?: PodGalleryAccess | null; signedOut?: PodGallerySignedOut } = {}) => {
      cleanup();
      render(
        <PodRelayProvider access={options.relay === false ? null : { sessionKey: KEY, open: async () => fakeRelay().relay }}>
          <PodGalleryProvider access={options.access === undefined ? accessFor(pod) : options.access} signedOut={options.signedOut ?? null}>
            <GalleryModal mode="select" isOpen {...props} />
          </PodGalleryProvider>
        </PodRelayProvider>,
      );
      return screen.queryByRole("group", { name: "Library source" });
    };
    for (const forceFilter of [undefined, "image", "video", "audio"]) expect(picker({ forceFilter })).toBeTruthy();
    // ArtCraft takes no 3D upload, so a 3D picker could use nothing from the pod.
    for (const forceFilter of ["mesh", "splat"]) expect(picker({ forceFilter })).toBeNull();
    expect(picker({}, { relay: false })).toBeNull();
    expect(picker({}, { access: { ...accessFor(pod), storageUnknown: "no storage" } })).toBeNull();
    // Signing in reloads the app and would lose what the picker was opened for.
    expect(picker({}, { access: null, signedOut: { signInAgain: vi.fn() } })).toBeNull();
    await act(async () => undefined);
    expect(world.panelLoads).toBe(0);
  });

  it("opens on the ArtCraft library, loads the pod code only when My pod is chosen, and puts focus on the switch", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByRole("button", { name: "ArtCraft library" }).getAttribute("aria-pressed")).toBe("true");
    expect(world.panelLoads).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "My pod" }));
    expect(await screen.findByRole("button", { name: "Item 1" })).toBeTruthy();
    expect(world.panelLoads).toBe(1);
    expect(screen.queryByText("All Assets", { selector: "button" })).toBeNull();
    // The switch was re-created by choosing; focus is on the chosen button, not lost.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "My pod" }));

    fireEvent.click(screen.getByRole("button", { name: "ArtCraft library" }));
    expect(screen.queryByRole("button", { name: "Item 1" })).toBeNull();
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "ArtCraft library" }));
  });

  it("opens at My pod when a notice asks for it, once, and at the ArtCraft library when there is no pod", async () => {
    galleryModalVisibleViewMode.value = false;
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const { rerender } = render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    act(() => openMyPod());
    expect(await screen.findByRole("button", { name: "Item 1" })).toBeTruthy();
    // The person's next choice is theirs.
    fireEvent.click(screen.getByRole("button", { name: "ArtCraft library" }));
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
    rerender(
      <PodGalleryProvider access={null}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    act(() => openMyPod());
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
  });

  it("hands a picker's caller the hosted item once the picked pod item is uploaded", async () => {
    const pod = testPod([page([asset(1), asset(2, { kind: "video", declaredType: "video/mp4" })])], { files: pngFiles(2) });
    const fake = fakeRelay();
    const onUseSelected = vi.fn();
    render(
      <PodRelayProvider access={{ sessionKey: KEY, open: async () => fake.relay }}>
        <PodGalleryProvider access={accessFor(pod)}>
          <GalleryModal mode="select" isOpen forceFilter="image" maxSelections={1} onUseSelected={onUseSelected} />
        </PodGalleryProvider>
      </PodRelayProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    fireEvent.click(await screen.findByRole("button", { name: "Item 1" }));
    // The picker takes images: the video is not listed.
    expect(screen.queryByRole("button", { name: "Item 2" })).toBeNull();
    expect(fake.imports).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Upload and use" }));
    await waitFor(() => expect(onUseSelected).toHaveBeenCalledTimes(1));
    expect(onUseSelected.mock.calls[0]![0]).toEqual([expect.objectContaining({ id: "m_1", fullImage: "https://cdn.example/m_1", mediaClass: "image", label: "Item 1" })]);
  });

  it("keeps the switch and the header on screen while the panel's code is loading", async () => {
    let open!: () => void;
    world.gate = new Promise<void>((resolve) => (open = resolve));
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    expect(screen.getByTestId("pod-skeleton")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "My pod" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "ArtCraft library" })).toBeTruthy();
    expect(screen.queryByText("All Assets", { selector: "button" })).toBeNull();
    await act(async () => open());
    expect(await screen.findByRole("button", { name: "Item 1" })).toBeTruthy();
  });

  it("shows a fixed sentence and a way back when the panel fails, never the error's text", async () => {
    world.explode = true;
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    expect(await screen.findByText("My pod couldn't be shown")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("secret");
    error.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Back to the ArtCraft library" }));
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
  });

  it("starts the panel again for a different account, so nothing of the old one stays on screen", async () => {
    const alice = testPod([page([asset(1, { name: "Alice's" })])], { files: pngFiles(1) });
    const bob = testPod([page([asset(1, { name: "Bob's" })])], { files: pngFiles(1) });
    const { rerender } = render(
      <PodGalleryProvider access={accessFor(alice)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    await screen.findByRole("button", { name: "Alice's" });
    rerender(
      <PodGalleryProvider access={accessFor(bob, "https://bob.example/profile/card#me")}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    await screen.findByRole("button", { name: "Bob's" });
    expect(screen.queryByRole("button", { name: "Alice's" })).toBeNull();
  });
});

describe("what the gallery lets go of", () => {
  it("releases every picture the pod view held when the gallery closes, and does not show the ArtCraft library as it goes", async () => {
    const pod = testPod([page([asset(1), asset(2)])], { files: pngFiles(2) });
    render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    await waitFor(() => expect(pod.tileCounts.acquired).toBe(2));
    fireEvent.click(await screen.findByRole("button", { name: "Item 1" }));
    await waitFor(() => expect(pod.viewerCounts.acquired).toBe(1));
    expect(pod.tileCounts.released).toBe(0);

    act(() => {
      galleryModalVisibleViewMode.value = false;
    });
    // Neither the panel nor the hosted library is on screen at any point after closing.
    expect(screen.queryByRole("button", { name: "Item 1" })).toBeNull();
    expect(screen.queryByText("All Assets", { selector: "button" })).toBeNull();
    // Closing frees the pictures, not just the holds: every blob URL made is revoked.
    expect(pod.objectUrls.revokeObjectURL).toHaveBeenCalledTimes(pod.objectUrls.createObjectURL.mock.calls.length);
    expect(pod.tileLoader.stats().entries).toBe(0);
    expect(pod.viewerLoader.stats().entries).toBe(0);
  });

  it("releases everything when the pod is disconnected, and returns to the ArtCraft library", async () => {
    const pod = testPod([page([asset(1), asset(2)])], { files: pngFiles(2) });
    const { rerender } = render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    await waitFor(() => expect(pod.tileCounts.acquired).toBe(2));
    rerender(
      <PodGalleryProvider access={null}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(pod.objectUrls.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("My pod")).toBeNull();
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
  });

  it("says why the pod cannot be read as the person when no storage was found, offers no sign-in, and reads nothing", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const open = vi.fn(async () => pod.library);
    const sentence = "ArtCraft cannot make requests to your pod as you: the reason Settings gives.";
    render(
      <PodGalleryProvider access={{ sessionKey: KEY, open, storageUnknown: sentence }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    await act(async () => undefined);
    expect(screen.getByRole("alert").textContent).toContain(sentence);
    // Signing in again cannot help here, so neither the words nor the button are offered.
    expect(screen.queryByText(/signed out/)).toBeNull();
    expect(screen.queryByText(/Couldn't read your pod library/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    // No message without one from the app; the way on is Settings.
    expect(screen.queryByRole("button", { name: /copy message/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    // Nothing is read from the pod as nobody, and the panel's code is not loaded.
    expect(open).not.toHaveBeenCalled();
    expect(world.panelLoads).toBe(0);
    // Still My pod, not the ArtCraft library behind it.
    expect(screen.getByRole("button", { name: "My pod" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("All Assets", { selector: "button" })).toBeNull();
  });

  it("copies the app's message for the people who run the pod, and shows it when it cannot be copied", async () => {
    const pod = testPod([page([])]);
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <PodGalleryProvider access={{ ...accessFor(pod), storageUnknown: "No storage.", supportMessage: "Please add my storage." }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    fireEvent.click(screen.getByRole("button", { name: /copy message/i }));
    expect(await screen.findByText(/^Copied/)).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith("Please add my storage.");
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(screen.getByRole("button", { name: /copy message/i }));
    expect(await screen.findByText("Please add my storage.")).toBeTruthy();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("keeps My pod when the session ends there, says to sign in again and offers it, and releases the pictures", async () => {
    const pod = testPod([page([asset(1), asset(2)])], { files: pngFiles(2) });
    const { rerender } = render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    await waitFor(() => expect(pod.tileCounts.acquired).toBe(2));
    // The gate ended the session: no access to the pod, but the window can sign in again.
    const signedOut: PodGallerySignedOut = { signInAgain: vi.fn() };
    rerender(
      <PodGalleryProvider access={null} signedOut={signedOut}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(pod.objectUrls.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "My pod" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/is not connected to your pod/);
    // Not the ArtCraft library behind it.
    expect(screen.queryByText("All Assets", { selector: "button" })).toBeNull();
    expect(signedOut.signInAgain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(signedOut.signInAgain).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Use another address" })).toBeNull();
    // Where no sign-in ever worked, the address may be the wrong one, and signing in again repeats it.
    const anotherAddress = vi.fn();
    rerender(
      <PodGalleryProvider access={null} signedOut={{ ...signedOut, anotherAddress }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use another address" }));
    expect(anotherAddress).toHaveBeenCalledTimes(1);
    expect(signedOut.signInAgain).toHaveBeenCalledTimes(1);
    // While the app asks, the button waits and says so; an answer is written where the person looks.
    rerender(
      <PodGalleryProvider access={null} signedOut={{ ...signedOut, asking: true }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(screen.getByRole("button", { name: "My pod" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("button", { name: "Sign in again" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("pod-signed-out-status").textContent).toMatch(/dialog/);
    // The status line is its own live region, outside the alert, so its changes do not re-announce the alert.
    expect(screen.getByRole("alert").contains(screen.getByTestId("pod-signed-out-status"))).toBe(false);
    rerender(
      <PodGalleryProvider access={null} signedOut={{ ...signedOut, problem: "Out of tries.", canPress: false }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(screen.getByTestId("pod-signed-out-status").textContent).toBe("Out of tries.");
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
    // A sign-in in progress replaces "Sign in again" with its own step and next click.
    const press = vi.fn();
    rerender(
      <PodGalleryProvider access={null} signedOut={{ ...signedOut, step: { status: "Nothing has started yet.", action: { label: "Continue sign-in", press } } }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(screen.getByRole("button", { name: "My pod" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("pod-sign-in-step-status").textContent).toBe("Nothing has started yet.");
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(press).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue sign-in" }));
    expect(press).toHaveBeenCalledTimes(1);
    // The person can still go to the ArtCraft library.
    fireEvent.click(screen.getByRole("button", { name: "ArtCraft library" }));
    expect(screen.getByText("All Assets", { selector: "button" })).toBeTruthy();
  });

  it("says the session has ended only when it did, and otherwise that the window is not connected", async () => {
    const pod = testPod([page([asset(1)])], { files: pngFiles(1) });
    const { rerender } = render(
      <PodGalleryProvider access={accessFor(pod)}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "My pod" }));
    // A stored sign-in that could not be restored (the provider unreachable at launch): not ended.
    const signedOut: PodGallerySignedOut = { signInAgain: vi.fn(), ended: false };
    rerender(
      <PodGalleryProvider access={null} signedOut={signedOut}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(screen.getByRole("alert").textContent).toMatch(/is not connected to your pod/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/signed out/);
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
    // A connected session that ended: says so.
    rerender(
      <PodGalleryProvider access={null} signedOut={{ ...signedOut, ended: true }}>
        <GalleryModal mode="view" />
      </PodGalleryProvider>,
    );
    expect(screen.getByRole("alert").textContent).toMatch(/signed out of your pod/);
  });
});
