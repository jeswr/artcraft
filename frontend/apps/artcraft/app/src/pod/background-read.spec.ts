// @vitest-environment node
import "fake-indexeddb/auto";
import { createMockOp } from "@jeswr/pod-auth/testing";
import { createDefaultAuth, createPodSession, type PodSessionConfig } from "@storyteller/pod-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionPortFor } from "./mirror-ports";
// Test doubles of pod-session (read only; nothing in that library is changed by this spec).
import { fakePodMode, memoryHint, memoryMarker, memoryPending } from "../../../../../libs/pod-session/src/lib/testing";

/**
 * M4 of the delta review: can a background read through the fetch the gallery and the mirror use
 * (`session.getBackgroundFetch()`) open the system browser by itself?
 *
 * The wiring is ArtCraft's real one: `createPodSession` + `createDefaultAuth` (pod-auth with
 * desktop-auth's `getCode`), against pod-auth's in-memory identity provider; `host.openUrl` is the
 * Tauri opener. The second test is the regression test for M4: a read that nobody asked the person
 * about used to open the browser; pod-session now refuses it and ends the session. The third is the
 * way back from that (M1 of the integration review): "Sign in again" in the same pod window, which
 * opens the browser only after the person's clicks.
 */
const config: PodSessionConfig = {
  clientId: "https://artcraft.example/solid-client-id.jsonld",
  redirectUri: "ai.artcraft.app:/oauth/callback",
  allowLoopbackHttp: false,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * The in-memory provider builds its responses with `new Response`, so they carry no final URL. The
 * platform `fetch` the app hands pod-auth always does, and pod-auth (since SDK #677's merged form)
 * refuses a response without one when it did not ask to follow redirects, so the stub sets it as
 * the platform would for a response that was not redirected.
 */
function withFinalUrl(response: Response, url: string): Response {
  if (response.url === "") Object.defineProperty(response, "url", { value: url });
  return response;
}

/** `listed`: the window has the app's origin gate, listing the sign-in server, ArtCraft's identity document, the profile and the pod (as a real pod window would after approval). */
async function connected({ listed = false }: { listed?: boolean } = {}) {
  const op = createMockOp({ requireInteraction: true, refreshTokens: true });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === config.clientId) {
      const document = await (await op.fetch(op.clientId)).json();
      return withFinalUrl(Response.json({ ...document, client_id: config.clientId, application_type: "native", redirect_uris: [config.redirectUri] }), request.url);
    }
    return withFinalUrl(await op.fetch(request), request.url);
  });
  let listener: ((urls: string[]) => void) | null = null;
  const opened: string[] = [];
  const host = {
    async onOpenUrl(handler: (urls: string[]) => void) {
      listener = handler;
      return () => undefined;
    },
    async openUrl(url: string) {
      opened.push(url);
      const callback = await op.getCode(new URL(url), new AbortController().signal);
      queueMicrotask(() => listener?.([callback]));
    },
  };
  const issuer = new URL(op.issuer).origin;
  // Page storage, which outlives a window rebuild.
  const pending = memoryPending({ hint: { kind: "issuer", issuer: op.issuer } });
  const lastSignIn = memoryHint();
  const modes: ReturnType<typeof fakePodMode>[] = [];
  /** A pod window as the app builds it; `fresh` is the one-shot grant a dialog in this process left. */
  const podWindow = (fresh: string | null) =>
    createPodSession({
      config,
      createAuth: (options) => createDefaultAuth(config, host, options),
      wipeStores: async () => "wiped",
      podMode: (() => {
        const mode = fakePodMode({ podWindow: true, issuer, fresh, ...(listed ? { listed: [issuer, new URL(config.clientId ?? "").origin, new URL(op.root).origin, new URL(op.webId ?? "").origin] } : {}) });
        modes.push(mode);
        return mode;
      })(),
      marker: memoryMarker(),
      pending,
      signedIn: lastSignIn,
      selfTest: async () => ({ ok: true }),
    });
  const session = podWindow(issuer);
  await session.start();
  // The person's own sign-in: the click, the provider confirmation, the click that opens the browser.
  const signedIn = session.beginSignIn();
  await vi.waitFor(() => expect(session.getState().kind).toBe("confirm-provider"));
  session.openBrowser();
  await signedIn;
  expect(session.getState().kind).toBe("connected");
  expect(opened).toHaveLength(1); // the person's own sign-in
  return { op, session, opened, podWindow, issuer, modes, podFetch: session.getBackgroundFetch()! };
}

/** Five minutes is the mock token's lifetime: a day later the cached access token is expired. */
const aDayLater = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 24 * 3600_000);
};

describe("a background read through the session's fetch", () => {
  it("renews an expired token with the refresh token and opens nothing", async () => {
    const { op, opened, podFetch } = await connected();
    aDayLater();
    const response = await podFetch(`${op.root}private`);
    expect(response.status).toBe(200);
    expect(op.stats.refreshes).toBe(1);
    expect(opened).toHaveLength(1);
  });

  // A read that nobody asked the person about must never open the browser. Before the gate it did:
  // opened.length === 2, a second `GET /authorize` + `POST /token`, and the session stayed "connected".
  it("after a failed refresh, does not open the system browser to sign in again (M4)", async () => {
    const { op, session, opened, podFetch } = await connected();
    op.failRefresh("invalid_grant");
    aDayLater();
    await podFetch(`${op.root}private`).catch(() => undefined);
    expect(opened).toHaveLength(1);
    // The session is no longer connected, so the mirror pauses and the gallery says "sign in again".
    expect(session.getState()).toEqual({ kind: "error", error: "session-ended" });
    expect(session.getFetch()).toBeNull();
    expect(session.getBackgroundFetch()).toBeNull();
    expect(sessionPortFor(session, op.webId).isConnected()).toBe(false);
  });

  it("after a refresh the provider could not answer for now, stays connected, opens nothing, and the next read works", async () => {
    const { op, session, opened, podFetch } = await connected();
    op.failRefresh("temporarily_unavailable");
    aDayLater();
    await podFetch(`${op.root}private`).catch(() => undefined);
    expect(opened).toHaveLength(1);
    expect(session.getState().kind).toBe("connected");
    op.failRefresh(undefined);
    expect((await podFetch(`${op.root}private`)).status).toBe(200);
    expect(opened).toHaveLength(1);
  });

  it("after the gate ended the session, signs in again from the same pod window, opening the browser only after the clicks (M1)", async () => {
    const { op, session, opened, podWindow, issuer, podFetch } = await connected();
    op.failRefresh("invalid_grant");
    aDayLater();
    await podFetch(`${op.root}private`).catch(() => undefined);
    // The person is offered a way back, and nothing has opened.
    expect(session.getState()).toEqual({ kind: "error", error: "session-ended" });
    expect(session.canSignInAgain()).toBe(true);
    // The click asks the app (its dialog names the window's own issuer); the app rebuilds the window.
    await session.signInAgain();
    expect(opened).toHaveLength(1);
    const rebuilt = podWindow(issuer);
    await rebuilt.start();
    expect(rebuilt.getState()).toEqual({ kind: "ready-to-sign-in", issuer });
    expect(opened).toHaveLength(1);
    const signedIn = rebuilt.beginSignIn();
    await vi.waitFor(() => expect(rebuilt.getState().kind).toBe("confirm-provider"));
    expect(opened).toHaveLength(1);
    rebuilt.openBrowser();
    await signedIn;
    expect(rebuilt.getState().kind).toBe("connected");
    expect(opened).toHaveLength(2);
    expect((await rebuilt.getFetch()!(`${op.root}private`)).status).toBe(200);
  });

  // L3 of the round-4 review: a background read to an address the window's policy does not list used
  // to ask the app, whose native "allow this address" dialog then opened with nobody having pressed
  // anything. Now it is refused at once, and Settings offers to allow it.
  it("to an address the window does not list, asks the app nothing and opens nothing, and the session says which", async () => {
    const { op, session, opened, modes } = await connected({ listed: true });
    const mode = modes[0]!;
    const sent: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Request(input, init).url);
      return inner(input, init);
    });
    const error = await session.getBackgroundFetch("mirror")!("https://files.example/alice/settings/publicTypeIndex.ttl").catch((e: unknown) => e);
    expect((error as { reason?: string }).reason).toBe("needs-approval");
    expect(mode.requested).toEqual([]);
    expect(mode.log).not.toContain("add-origin");
    expect(sent).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(session.getState()).toEqual({ kind: "connected", webId: op.webId, approval: { origin: "https://files.example", readers: ["mirror"] } });
    // The listed pod still reads as before.
    expect((await session.getBackgroundFetch("gallery")!(`${op.root}private`)).status).toBe(200);
    // Only the person's click asks the app.
    await session.allowBlockedOrigin();
    expect(mode.requested).toEqual(["https://files.example"]);
    expect(mode.purposes).toEqual(["storage"]);
  });
});
