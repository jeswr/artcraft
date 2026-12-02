// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { PodGalleryProvider, type PodGalleryAccess, type PodLibrary } from "@storyteller/pod-gallery";
import { usePodRelayAccess, type PodRelayAccess } from "@storyteller/pod-relay";
import { afterEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  const username = { value: { username: "alice_hosted" } as { username: string } | null, peek: () => world.username.value };
  return { username, loads: 0, started: [] as { deps: { account: () => unknown; openLibrary: () => Promise<unknown> }; dispose: ReturnType<typeof vi.fn> }[] };
});
vi.mock("~/signals", () => ({ authentication: { userInfo: world.username } }));
vi.mock("@preact/signals-react/runtime", () => ({ useSignals: () => undefined }));
vi.mock("@storyteller/api", () => ({ StorytellerApiHostStore: { getInstance: () => ({ getApiSchemeAndHost: () => "https://api.example" }) } }));
// The host reaches the relay through the one pod-runtimes entry; the other two runtimes are not under test here.
vi.mock("./mirror-runtime", () => ({ startPodMirror: vi.fn() }));
vi.mock("./gallery-runtime", () => ({ buildPodLibrary: vi.fn() }));
vi.mock("./relay-runtime", () => {
  world.loads++;
  return {
    startRelay: async (deps: { account: () => unknown; openLibrary: () => Promise<unknown> }) => {
      const entry = { deps, dispose: vi.fn() };
      world.started.push(entry);
      return { relay: { import: vi.fn(), imported: vi.fn(), subscribe: vi.fn() }, dispose: entry.dispose };
    },
  };
});

import { PodRelayHost } from "./PodRelayHost";

const WEB_ID = "https://alice.example/profile/card#me";
const LIBRARY = { source: {} } as unknown as PodLibrary;

let seen: PodRelayAccess | null = null;
function Probe() {
  seen = usePodRelayAccess();
  return null;
}

function mount(access: PodGalleryAccess | null) {
  const view = (next: PodGalleryAccess | null) => (
    <PodGalleryProvider access={next}>
      <PodRelayHost>
        <Probe />
      </PodRelayHost>
    </PodGalleryProvider>
  );
  const rendered = render(view(access));
  return { ...rendered, set: (next: PodGalleryAccess | null) => rendered.rerender(view(next)) };
}

const gallery = (webId = WEB_ID): PodGalleryAccess => ({ sessionKey: webId, open: async () => LIBRARY });

afterEach(() => {
  cleanup();
  seen = null;
  world.started.length = 0;
  world.username.value = { username: "alice_hosted" };
});

describe("the relay host", () => {
  it("offers nothing without a connected pod, or without a signed-in ArtCraft account, and loads nothing", () => {
    mount(null);
    expect(seen).toBeNull();
    cleanup();
    world.username.value = null;
    mount(gallery());
    expect(seen).toBeNull();
    expect(world.started).toHaveLength(0);
  });

  it("loads the relay on first use only, reading the accounts live and the library from the gallery", async () => {
    mount(gallery());
    expect(seen).not.toBeNull();
    expect(world.started).toHaveLength(0);
    await act(async () => void (await seen!.open()));
    await act(async () => void (await seen!.open()));
    expect(world.started).toHaveLength(1);
    const { deps } = world.started[0]!;
    expect(deps.account()).toEqual({ webId: WEB_ID, username: "alice_hosted", host: "https://api.example" });
    expect(await deps.openLibrary()).toBe(LIBRARY);
    world.username.value = null;
    expect(deps.account()).toBeNull();
  });

  it("drops the relay when the account changes and when the host goes away", async () => {
    const view = mount(gallery());
    await act(async () => void (await seen!.open()));
    const first = world.started[0]!;
    view.set(gallery("https://bob.example/profile/card#me"));
    await vi.waitFor(() => expect(first.dispose).toHaveBeenCalledTimes(1));
    await act(async () => void (await seen!.open()));
    expect(world.started).toHaveLength(2);
    view.unmount();
    await vi.waitFor(() => expect(world.started[1]!.dispose).toHaveBeenCalledTimes(1));
  });
});
