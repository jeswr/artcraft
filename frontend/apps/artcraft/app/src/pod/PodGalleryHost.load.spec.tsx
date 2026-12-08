// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.5
import { cleanup, render } from "@testing-library/react";
import { usePodGalleryAccess } from "@storyteller/pod-gallery";
import { afterEach, expect, it, vi } from "vitest";

// The pod code cannot be loaded (a chunk that is missing or throws while it evaluates).
vi.mock("./pod-runtimes", () => {
  throw new Error("chunk failed to load");
});

import type { PodSession, PodSessionState } from "@storyteller/pod-session";
import { PodGalleryHost } from "./PodGalleryHost";

afterEach(cleanup);

let access: ReturnType<typeof usePodGalleryAccess> = null;
function Probe() {
  access = usePodGalleryAccess();
  return null;
}

it("says the pod code could not be loaded, not that the pod could not be read (review F4)", async () => {
  const state = { kind: "connected", webId: "https://alice.example/profile/card#me" } as PodSessionState;
  const session = {
    inPodMode: () => false,
    getState: () => state,
    subscribe: () => () => undefined,
    getFetch: () => vi.fn(),
    getBackgroundFetch: () => vi.fn(),
    canSignInAgain: () => false,
  } as unknown as PodSession;
  render(
    <PodGalleryHost session={session}>
      <Probe />
    </PodGalleryHost>,
  );
  await expect(access!.open()).rejects.toMatchObject({ kind: "code-unavailable" });
});
