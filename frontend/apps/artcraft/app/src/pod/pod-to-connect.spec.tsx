// @vitest-environment jsdom
// AUTHORED-BY Claude Opus 5.6
import { type PodGallerySignedOut, PodGalleryProvider } from "@storyteller/pod-gallery";
import { type PodSession, PodSessionProvider, type PodSessionState } from "@storyteller/pod-session";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { usePodToConnect } from "./pod-to-connect";

afterEach(cleanup);

function Probe() {
  const toConnect = usePodToConnect();
  if (toConnect !== null && typeof toConnect === "object" && "status" in toConnect) return <p>{`${toConnect.status} [${toConnect.action?.label}]`}</p>;
  return <p>{toConnect === null ? "nothing" : toConnect === "connecting" ? "connecting" : "connect"}</p>;
}

/** What a pod window offers in this state. */
function offered(state: PodSessionState, settled = true) {
  const session = {
    configCheck: () => "ok",
    inPodMode: () => true,
    finishing: () => false,
    getState: () => state,
    subscribe: () => () => undefined,
    canSignInAgain: () => settled && state.kind === "disconnected",
    canTryAnotherAddress: () => false,
  } as unknown as PodSession;
  render(<PodSessionProvider session={session} startNow={false}><Probe /></PodSessionProvider>);
  const text = screen.getByText(/./).textContent;
  cleanup();
  return text;
}

it("waits only for what is under way", () => {
  expect(offered({ kind: "disconnected" }, false)).toBe("connecting");
  expect(offered({ kind: "connecting", issuer: "https://pod.example" })).toBe("connecting");
  expect(offered({ kind: "signing-in", issuer: "https://pod.example" })).toBe("connecting");
});

// "Connecting to your pod" stayed for good on a computer that cannot connect one.
it("leads to Settings, which says why, when nothing is under way", () => {
  const waitsForNobody: PodSessionState[] = [
    { kind: "unsupported", reason: "web-locks-missing" },
    { kind: "signed-out-locally" },
    { kind: "disconnected", outcome: "declined" },
    { kind: "error", error: "wipe-failed" },
    { kind: "confirm-provider", provider: "https://idp.example" },
  ];
  for (const state of waitsForNobody) expect(offered(state)).toBe("connect");
});

/** What the dialogs offer when "My pod" offers this. */
function besideMyPod(signedOut: Partial<PodGallerySignedOut>) {
  render(<PodGalleryProvider access={null} signedOut={{ signInAgain: () => undefined, ...signedOut }}><Probe /></PodGalleryProvider>);
  const text = screen.getByText(/./).textContent;
  cleanup();
  return text;
}

// "Sign in" was offered in each of these, and pressing it did nothing.
it("offers Sign in only where pressing it starts one", () => {
  expect(besideMyPod({ canPress: true, problem: "It did not work." })).toBe("nothing");
  expect(besideMyPod({ asking: true, canPress: false })).toBe("connecting");
  expect(besideMyPod({ canPress: false, problem: "Restart ArtCraft to be asked again." })).toBe("Restart ArtCraft to be asked again. [Open Settings]");
  expect(besideMyPod({ step: { status: "Your account signs in elsewhere.", action: { label: "Go on", press: () => undefined } } })).toBe("Your account signs in elsewhere. [Go on]");
});
