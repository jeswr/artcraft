import { type PodSession, PodSessionProvider } from "@storyteller/pod-session";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SettingsModal from "./settings-modal";

// The other accounts ask the desktop app about themselves.
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: async () => ({ status: "success", payload: {} }) }));
vi.mock("@tauri-apps/api/event", async (original) => ({ ...(await original<object>()), listen: async () => () => undefined }));
vi.stubGlobal("fetch", async () => new Response("{}"));

afterEach(cleanup);

const state = { kind: "disconnected" };
const session = {
  getState: () => state,
  subscribe: () => () => undefined,
  start: async () => undefined,
  inPodMode: () => false,
  finishing: () => false,
  canSignInAgain: () => false,
  canTryAnotherAddress: () => false,
  triedAddress: () => null,
  lastService: () => null,
  configCheck: () => "ok",
} as unknown as PodSession;

const show = (section: "general" | "accounts") =>
  render(
    <PodSessionProvider session={session} startNow={false}>
      <SettingsModal isOpen onClose={() => undefined} globalAccountLogoutCallback={() => undefined} initialSection={section} />
    </PodSessionProvider>,
  );

describe("SettingsModal", () => {
  it("opened for the pod, puts the focus on the pod and not on the first section", async () => {
    show("accounts");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: /pod/ })));
  });

  it("opened from the Settings button, leaves the focus where a dialog puts it", async () => {
    show("general");
    await waitFor(() => expect(document.activeElement?.closest('[role="dialog"]')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.activeElement?.tagName).toBe("BUTTON");
  });
});
