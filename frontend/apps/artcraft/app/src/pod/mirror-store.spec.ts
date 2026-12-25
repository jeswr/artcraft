// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  createPodClient: vi.fn(),
  createTypeIndex: vi.fn(() => ({ findAll: vi.fn(), register: vi.fn() })),
  openCreativeAssetStore: vi.fn(),
  checkOwnerOnly: vi.fn(),
  checkOwnerOnlyAuto: vi.fn(),
  checkPresetAccess: vi.fn(),
  accessModel: vi.fn(),
}));
vi.mock("@jeswr/storage-client", async (importActual) => ({ ...(await importActual<typeof import("@jeswr/storage-client")>()), createPodClient: sdk.createPodClient }));
vi.mock("@jeswr/pod-type-index", () => ({ createTypeIndex: sdk.createTypeIndex }));
vi.mock("@jeswr/pod-access", () => ({ checkOwnerOnly: sdk.checkOwnerOnly, checkOwnerOnlyAuto: sdk.checkOwnerOnlyAuto, checkPresetAccess: sdk.checkPresetAccess }));
vi.mock("@jeswr/pod-access/requests-solid", () => ({ accessModel: sdk.accessModel }));
vi.mock("@storyteller/pod-mirror", async (importActual) => ({ ...(await importActual<typeof import("@storyteller/pod-mirror")>()), openCreativeAssetStore: sdk.openCreativeAssetStore }));

import { createMemoryMirrorJournal } from "@storyteller/pod-mirror";
import { createPodStores, type PodStoresDeps, profileDocumentOf, withQueuedRegistrations } from "./mirror-store";

/** The stores of one copier alone. */
const signedInAbove = vi.fn<PodStoresDeps["signedInAbove"]>(async () => "closed");
const createStoreOpener = (deps: Omit<PodStoresDeps, "allowUnknownExposureFor" | "signedInAbove">) => createPodStores({ signedInAbove, ...deps, allowUnknownExposureFor: () => false }).openStore;
const createDocumentsOpener = (deps: Omit<PodStoresDeps, "journal" | "signedInAbove">) => createPodStores({ signedInAbove, ...deps, journal: createMemoryMirrorJournal() }).documentsOpener();

const WEB_ID = "https://alice.example/profile/card#me";
const ROOT = "https://alice.example/";
const signal = new AbortController().signal;
const UNADVERTISED = { accessControl: { state: "unknown", evidence: "header:none", detail: { model: "none" } } };

beforeEach(() => {
  vi.clearAllMocks();
  sdk.createPodClient.mockResolvedValue({ storage: { root: ROOT, features: UNADVERTISED }, features: { protocol: "solid" } });
  sdk.checkOwnerOnly.mockResolvedValue({ private: true, reasons: [] });
  sdk.accessModel.mockResolvedValue("wac");
  sdk.openCreativeAssetStore.mockResolvedValue({
    ok: true,
    value: { library: null, put: vi.fn(), attachThumbnail: vi.fn(), remove: vi.fn(), resumePending: vi.fn(), ensureLibrary: vi.fn() },
  });
});

describe("the profile document", () => {
  it("is the WebID without its fragment", () => {
    expect(profileDocumentOf(WEB_ID)).toBe("https://alice.example/profile/card");
  });
});

describe("opening the pod store", () => {
  it("uses the pod session's own fetch for every pod call and nothing else", async () => {
    const podFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const open = createStoreOpener({ podFetch: () => podFetch as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    const result = await open(signal, { allowUnknownExposureFor: () => false });
    expect(result.ok).toBe(true);
    expect(sdk.createPodClient).toHaveBeenCalledWith(expect.objectContaining({ storage: "https://alice.example/profile/card" }));
    expect(sdk.createTypeIndex).toHaveBeenCalledWith(expect.objectContaining({ profile: WEB_ID }));
    const init = { method: "HEAD" };
    await sdk.createPodClient.mock.calls[0][0].fetch("https://alice.example/a", init);
    await (sdk.createTypeIndex.mock.calls[0] as unknown as [{ fetch: typeof fetch }])[0].fetch("https://alice.example/b", init);
    expect(podFetch.mock.calls).toEqual([
      ["https://alice.example/a", init],
      ["https://alice.example/b", init],
    ]);
  });

  it("tells the mirror when the pod refused a request of the store as the person (401), and only then", async () => {
    let status = 200;
    const podFetch = vi.fn(async () => new Response(null, { status }));
    const open = createStoreOpener({ podFetch: () => podFetch as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    const result = await open(signal, { allowUnknownExposureFor: () => false });
    if (!result.ok) throw new Error("expected a store");
    const storeFetch = sdk.createPodClient.mock.calls[0][0].fetch as typeof fetch;
    status = 403;
    await storeFetch("https://alice.example/");
    expect(result.store.refusedSignIn?.()).toBe(false);
    status = 401;
    await storeFetch("https://alice.example/");
    expect(result.store.refusedSignIn?.()).toBe(true);
  });

  it("says the pod refused the person when the store could not be opened after a 401", async () => {
    const podFetch = vi.fn(async () => new Response(null, { status: 401 }));
    const open = createStoreOpener({ podFetch: () => podFetch as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    sdk.openCreativeAssetStore.mockImplementation(async () => {
      await sdk.createPodClient.mock.calls.at(-1)?.[0].fetch("https://alice.example/settings/prefs.ttl");
      return { ok: false, error: { kind: "failed" } };
    });
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "refused" });
    podFetch.mockImplementation(async () => new Response(null, { status: 403 }));
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "failed" });
  });

  it("scopes the delete journal to this WebID and this storage", async () => {
    const journal = createMemoryMirrorJournal();
    const spy = vi.spyOn(journal, "deletesFor");
    await createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal })(signal, { allowUnknownExposureFor: () => false });
    expect(spy).toHaveBeenCalledWith(WEB_ID, ROOT);
  });

  it("hands the store this scope's delete journal, with every pending delete listed (the mirror's veto decides, not a filter)", async () => {
    const journal = createMemoryMirrorJournal();
    const deletes = journal.deletesFor(WEB_ID, ROOT);
    await deletes.put({ descriptionUrl: `${ROOT}creative-assets/2026/06/paired`, shardUrl: `${ROOT}creative-assets/2026/06/`, phase: "intent" });
    await journal.create({ webId: WEB_ID, username: "alice", token: "m_1", state: "saved", attempts: 0, createdAt: 1, updatedAt: 1, descriptionUrl: `${ROOT}creative-assets/2026/06/paired` });
    await createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal })(signal, { allowUnknownExposureFor: () => false });
    const handed = sdk.openCreativeAssetStore.mock.calls[0][0].journal;
    expect((await handed.list()).map((entry: { descriptionUrl: string }) => entry.descriptionUrl)).toEqual([`${ROOT}creative-assets/2026/06/paired`]);
  });

  it("passes the 'allow unknown exposure' choice through, and only that", async () => {
    const open = createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    const allow = (url: string) => url.startsWith("https://pod.example/confirmed/");
    await open(signal, { allowUnknownExposureFor: allow });
    expect(sdk.openCreativeAssetStore.mock.calls[0][0].allowUnknownExposureFor).toBe(allow);
  });

  it("reports the exposure target: the library once it exists, the storage root before", async () => {
    const open = createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    const first = await open(signal, { allowUnknownExposureFor: () => false });
    if (!first.ok) throw new Error("expected a store");
    expect(first.store.exposureTarget()).toBe(ROOT);
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: { library: `${ROOT}creative-assets/`, ensureLibrary: vi.fn() } });
    const second = await open(signal, { allowUnknownExposureFor: () => false });
    if (!second.ok) throw new Error("expected a store");
    expect(second.store.exposureTarget()).toBe(`${ROOT}creative-assets/`);
  });

  it("does not open anything without a session fetch, and maps failures to a closed reason", async () => {
    const journal = createMemoryMirrorJournal();
    expect(await createStoreOpener({ podFetch: () => null, webId: WEB_ID, journal })(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "failed" });
    expect(sdk.createPodClient).not.toHaveBeenCalled();
    const open = createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal });
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: false, error: { kind: "offline" } });
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "offline" });
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: false, error: { kind: "failed" } });
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "failed" });
    sdk.createPodClient.mockRejectedValue(new Error("secret detail"));
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "offline" });
  });

  it("tells a pod that answers with errors from one that does not answer", async () => {
    const answers = { throws: false };
    const fetched = async () => {
      if (answers.throws) throw new TypeError("network");
      return new Response("", { status: 502 });
    };
    const open = createStoreOpener({ podFetch: () => fetched as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
    sdk.createPodClient.mockImplementation(async ({ fetch }: { fetch: typeof globalThis.fetch }) => {
      await fetch("https://pod.example/");
      throw new Error("no storage");
    });
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "failed" });
    answers.throws = true;
    expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "offline" });
  });
});

// The request still under way when set-up failed used to make a pod that had answered look like one that does not.
it("does not take a request still under way for a pod that does not answer", async () => {
  const fetched = (url: string) => (url.endsWith("slow") ? new Promise(() => undefined) : Promise.resolve(new Response("", { status: 502 })));
  sdk.createPodClient.mockImplementation(async ({ fetch }: { fetch: typeof globalThis.fetch }) => {
    await fetch(`${ROOT}first`);
    void fetch(`${ROOT}slow`);
    throw new Error("no storage");
  });
  const open = createStoreOpener({ podFetch: () => fetched as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() });
  expect(await open(signal, { allowUnknownExposureFor: () => false })).toEqual({ ok: false, reason: "failed" });
});

describe("the access model of the pod", () => {
  const probe = async (features: unknown = UNADVERTISED) => {
    sdk.createPodClient.mockResolvedValue({ storage: { root: ROOT, features }, features: { protocol: "solid" } });
    await createStoreOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, journal: createMemoryMirrorJournal() })(signal, { allowUnknownExposureFor: () => false });
    return sdk.openCreativeAssetStore.mock.calls[0][0].exposure as (url: string, signal?: AbortSignal, question?: { forNewMember?: boolean }) => Promise<string>;
  };
  const storageSeenByCheck = (call = 0) => sdk.checkOwnerOnly.mock.calls[call][0].storage;

  it("asks the SDK's detector when the server advertises no model, and tells the check WAC", async () => {
    const exposure = await probe();
    expect(await exposure(`${ROOT}creative-assets/`)).toBe("private");
    expect(sdk.accessModel).toHaveBeenCalledWith(expect.objectContaining({ storage: ROOT }));
    const seen = storageSeenByCheck();
    expect(seen.features.accessControl).toMatchObject({ state: "available", detail: { model: "wac" } });
    expect(seen.root).toBe(ROOT);
  });

  it("asks what is above an ACP pod until it is closed, keeps no other answer, and asks again after a while", async () => {
    sdk.accessModel.mockResolvedValue("acp");
    const answers: string[] = [];
    sdk.checkOwnerOnlyAuto.mockImplementation(async (options: { signedInAbove(root: string, signal?: AbortSignal): Promise<string> }) => {
      const above = await options.signedInAbove(ROOT, signal);
      answers.push(above);
      return { private: above === "closed", reasons: above === "closed" ? [] : [{ reason: "unknown-policy" }] };
    });
    signedInAbove.mockResolvedValueOnce("open");
    const exposure = await probe();
    expect(await exposure(`${ROOT}a/`)).toBe("unknown");
    expect(await exposure(`${ROOT}a/`)).toBe("private");
    expect(await exposure(`${ROOT}b/`)).toBe("private");
    expect(answers).toEqual(["open", "closed", "closed"]);
    expect(signedInAbove).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    signedInAbove.mockResolvedValueOnce("open");
    expect(await exposure(`${ROOT}b/`)).toBe("unknown");
    vi.mocked(Date.now).mockRestore();
    expect(signedInAbove).toHaveBeenCalledWith(ROOT, signal);
  });

  it("detects once, and not at all when the server already advertises a model", async () => {
    const exposure = await probe();
    await exposure(`${ROOT}a/`);
    await exposure(`${ROOT}b/`);
    expect(sdk.accessModel).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    sdk.checkOwnerOnly.mockResolvedValue({ private: true, reasons: [] });
    const advertised = { accessControl: { state: "available", evidence: "header:Link", detail: { model: "wac" } } };
    await (await probe(advertised))(`${ROOT}a/`);
    expect(sdk.accessModel).not.toHaveBeenCalled();
    expect(storageSeenByCheck().features).toBe(advertised);
  });

  it("asks the self-detecting check when the pod does not use WAC, and passes its answer on", async () => {
    for (const model of ["acp", "unknown"]) {
      vi.clearAllMocks();
      sdk.accessModel.mockResolvedValue(model);
      const exposure = await probe();
      sdk.checkOwnerOnlyAuto.mockResolvedValueOnce({ private: true, reasons: [] });
      expect(await exposure(ROOT, undefined, { forNewMember: true })).toBe("private");
      expect(sdk.checkOwnerOnlyAuto.mock.calls[0][0]).toMatchObject({ url: ROOT, ownerWebId: WEB_ID, forNewMember: true });
      sdk.checkOwnerOnlyAuto.mockResolvedValueOnce({ private: false, reasons: [{ reason: "non-owner" }] });
      expect(await exposure(`${ROOT}a/`)).toBe("exposed");
      sdk.checkOwnerOnlyAuto.mockResolvedValueOnce({ private: false, reasons: [{ reason: "unsupported-model" }] });
      expect(await exposure(`${ROOT}a/`)).toBe("unknown");
      expect(sdk.checkOwnerOnly).not.toHaveBeenCalled();
    }
  });

  it("does not run the WAC detector on a pod that advertises ACP", async () => {
    sdk.checkOwnerOnlyAuto.mockResolvedValue({ private: true, reasons: [] });
    const exposure = await probe({ accessControl: { state: "available", detail: { model: "acp" } } });
    expect(await exposure(ROOT)).toBe("private");
    expect(sdk.accessModel).not.toHaveBeenCalled();
  });

  // The page's own cookies for the pod would make a stranger's read look allowed, or a private one refused.
  it("asks as a stranger without the session or cookies", async () => {
    sdk.accessModel.mockResolvedValue("acp");
    sdk.checkOwnerOnlyAuto.mockResolvedValue({ private: true, reasons: [] });
    const cancel = new AbortController().signal;
    await (await probe())(ROOT, cancel);
    const asked = sdk.checkOwnerOnlyAuto.mock.calls[0][0];
    expect(asked.signal).toBe(cancel);
    const plain = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    await asked.publicFetch(ROOT, { method: "HEAD", credentials: "include" });
    expect(plain).toHaveBeenCalledWith(ROOT, { method: "HEAD", credentials: "omit" });
    plain.mockRestore();
  });

  // A new pod's root is often listed publicly while passing only the owner's access on. Asking about
  // the root itself refused every such pod.
  it("asks what a new library would inherit when the store does, and about the container itself otherwise", async () => {
    const exposure = await probe();
    await exposure(ROOT, undefined, { forNewMember: true });
    await exposure(`${ROOT}creative-assets/`);
    expect(sdk.checkOwnerOnly.mock.calls[0][0]).toMatchObject({ url: ROOT, ownerWebId: WEB_ID, forNewMember: true });
    expect(sdk.checkOwnerOnly.mock.calls[1][0]).not.toHaveProperty("forNewMember");
  });

  it("asks the same for the board copier, which may be the first to create the library", async () => {
    await createDocumentsOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, allowUnknownExposureFor: () => false })(signal);
    const exposure = sdk.openCreativeAssetStore.mock.calls[0][0].exposure as (url: string, signal?: AbortSignal, question?: { forNewMember?: boolean }) => Promise<string>;
    await exposure(ROOT, undefined, { forNewMember: true });
    expect(sdk.checkOwnerOnly.mock.calls[0][0]).toMatchObject({ url: ROOT, ownerWebId: WEB_ID, forNewMember: true });
  });

  // Community Solid Server with ACP says nothing about the person's own access, and a new pod there got no Type Index.
  it("vouches for the pod to the Type Index only on a clear answer that a new document would be private", async () => {
    sdk.accessModel.mockResolvedValue("acp");
    const openers = [
      () => probe(),
      () => createDocumentsOpener({ podFetch: () => vi.fn() as unknown as typeof fetch, webId: WEB_ID, allowUnknownExposureFor: () => true })(signal),
    ];
    for (const open of openers) {
      vi.clearAllMocks();
      await open();
      const [{ ownerOnlyInside }] = sdk.createTypeIndex.mock.calls[0] as unknown as [{ ownerOnlyInside: (url: string, signal: AbortSignal, document?: string) => Promise<boolean> }];
      const answers = [
        [{ private: true, reasons: [] }, true],
        [{ private: false, reasons: [{ reason: "non-owner" }] }, false],
        [{ private: false, reasons: [{ reason: "unknown" }] }, false],
      ] as const;
      for (const [answer, expected] of answers) {
        sdk.checkOwnerOnlyAuto.mockResolvedValueOnce(answer);
        expect(await ownerOnlyInside(ROOT, signal)).toBe(expected);
        expect(sdk.checkOwnerOnlyAuto.mock.lastCall?.[0]).toMatchObject({ url: ROOT, ownerWebId: WEB_ID, forNewMember: true, signal });
      }
      // Rules may already wait under the name of the document.
      sdk.checkOwnerOnlyAuto.mockResolvedValue({ private: true, reasons: [] });
      const index = `${ROOT}settings/privateTypeIndex.ttl`;
      for (const clear of [true, false]) {
        sdk.checkPresetAccess.mockResolvedValueOnce(clear);
        expect(await ownerOnlyInside(`${ROOT}settings/`, signal, index)).toBe(clear);
        expect(sdk.checkPresetAccess.mock.lastCall?.[0]).toMatchObject({ url: index, ownerWebId: WEB_ID, acpDialect: "detect", signal });
      }
    }
  });

  it("stops the check's own reads when the store cancels the question", async () => {
    const exposure = await probe();
    const cancel = new AbortController().signal;
    await exposure(`${ROOT}a/`, cancel);
    expect(sdk.checkOwnerOnly.mock.calls[0][0].signal).toBe(cancel);
  });

  it("does not turn a failed detection into an answer, and tries again next time", async () => {
    sdk.accessModel.mockRejectedValueOnce(new Error("503"));
    const exposure = await probe();
    await expect(exposure(`${ROOT}a/`)).rejects.toThrow();
    expect(sdk.checkOwnerOnly).not.toHaveBeenCalled();
    expect(await exposure(`${ROOT}a/`)).toBe("private");
    expect(sdk.accessModel).toHaveBeenCalledTimes(2);
  });
});

/**
 * The picture copier and the board copier each used to set the pod up: twice the requests, and both made
 * the same folder and documents, one of them refused.
 */
describe("copiers that run side by side", () => {
  const LIBRARY = `${ROOT}creative-assets/`;
  const session = vi.fn(async () => new Response(null)) as unknown as typeof fetch;
  const options = { allowUnknownExposureFor: () => false };
  const pod = () => {
    let podFetch = session;
    const stores = createPodStores({ podFetch: () => podFetch, signedInAbove, webId: WEB_ID, journal: createMemoryMirrorJournal(), ...options });
    return { stores, renewSession: () => void (podFetch = vi.fn() as unknown as typeof fetch) };
  };
  /** A media store that makes its library when `made` is called. */
  const mediaStore = () => {
    const made: (() => void)[] = [];
    const value = {
      library: null as string | null,
      ensureLibrary: vi.fn(() => new Promise((resolve) => made.push(() => resolve({ ok: true, value: { url: (value.library = LIBRARY), created: true, exposure: "private", probed: LIBRARY } })))),
    };
    return { value, made: () => made.splice(0).forEach((done) => done()) };
  };
  const setUps = () => sdk.createPodClient.mock.calls.length;
  beforeEach(() => {
    const storage = { root: ROOT, protocol: "solid", features: UNADVERTISED, isWithinStorage: (url: string) => url.startsWith(ROOT) };
    sdk.createPodClient.mockResolvedValue({ storage, features: { protocol: "solid" } });
  });

  it("set the pod up once, and make its library once, when they start together", async () => {
    const media = mediaStore();
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: media.value });
    const { stores } = pod();
    const mirror = stores.openStore(signal, options).then((opened) => (opened.ok ? opened.store.ensureLibrary(signal) : null));
    const copiers = [stores.documentsOpener()(signal), stores.documentsOpener()(signal)];
    await vi.waitFor(() => expect(media.value.ensureLibrary).toHaveBeenCalled());
    media.made();
    expect(await mirror).toMatchObject({ ok: true, value: { url: LIBRARY } });
    for (const copier of copiers) expect(await copier).toMatchObject({ ok: true, storageRoot: ROOT });
    expect(await stores.documentsOpener()(signal)).toMatchObject({ ok: true }); // one that starts later
    expect(setUps()).toBe(1);
    expect(media.value.ensureLibrary).toHaveBeenCalledTimes(1);
  });

  it("ask anew who can read the library each time the mirror does", async () => {
    const media = mediaStore();
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: media.value });
    const opened = await pod().stores.openStore(signal, options);
    if (!opened.ok) throw new Error("expected a store");
    for (const times of [1, 2]) {
      const report = opened.store.ensureLibrary(signal);
      expect(media.value.ensureLibrary).toHaveBeenCalledTimes(times);
      media.made();
      await report;
    }
  });

  it("set it up anew for whoever comes back, after a failure, and after the session changed", async () => {
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: { library: LIBRARY, ensureLibrary: vi.fn() } });
    const { stores, renewSession } = pod();
    const boards = stores.documentsOpener();
    await stores.openStore(signal, options);
    await boards(signal);
    expect(setUps()).toBe(1);
    await stores.openStore(signal, options); // the mirror asks again when something changed
    expect(setUps()).toBe(2);
    await boards(signal);
    await boards(signal);
    expect(setUps()).toBe(3);
    renewSession();
    await stores.documentsOpener()(signal);
    expect(setUps()).toBe(4);
    sdk.createPodClient.mockRejectedValueOnce(new Error("no answer"));
    expect(await stores.openStore(signal, options)).toEqual({ ok: false, reason: "offline" });
    expect(await stores.documentsOpener()(signal)).toMatchObject({ ok: true });
    expect(setUps()).toBe(6);
  });

  it("do not stop each other's set-up, which ends when all of them have stopped", async () => {
    const media = mediaStore();
    sdk.openCreativeAssetStore.mockResolvedValue({ ok: true, value: media.value });
    const { stores } = pod();
    const [first, second] = [new AbortController(), new AbortController()];
    const stopped = stores.documentsOpener()(first.signal);
    const other = stores.documentsOpener()(second.signal);
    await vi.waitFor(() => expect(media.value.ensureLibrary).toHaveBeenCalled());
    const [{ signal: running }] = media.value.ensureLibrary.mock.calls[0] as unknown as [{ signal: AbortSignal }];
    first.abort();
    expect(await stopped).toEqual({ ok: false, reason: "failed" });
    expect(running.aborted).toBe(false);
    media.made();
    expect(await other).toMatchObject({ ok: true });
    second.abort();
    expect(running.aborted).toBe(true);
    await stores.documentsOpener()(signal);
    expect(setUps()).toBe(2);
  });
});

describe("registering a library for every kind of thing in it", () => {
  const library = { container: `${ROOT}creative-assets/` };
  /** A Type Index whose registrations finish when told to. */
  const typeIndex = () => {
    const asked: { kind: string; finish(): void; fail(): void }[] = [];
    const index = {
      register: (kind: string) => new Promise<undefined>((resolve, reject) => asked.push({ kind, finish: () => resolve(undefined), fail: () => reject(new Error("412")) })),
    };
    return { asked, index: index as unknown as Parameters<typeof withQueuedRegistrations>[0] };
  };

  it("waits for the first kind, and does the others behind it, one at a time", async () => {
    const { asked, index } = typeIndex();
    const queued = withQueuedRegistrations(index, signal);
    let done = false;
    const first = queued.register("image", library).then(() => (done = true));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(done).toBe(false);
    asked[0].finish();
    await first;
    await queued.register("video", library);
    await queued.register("audio", library);
    const boards = queued.register("board", { container: `${library.container}projects/` });
    await vi.waitFor(() => expect(asked.map(({ kind }) => kind)).toEqual(["image", "video"]));
    asked[1].fail(); // does not stop the rest
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    asked[2].finish();
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    asked[3].finish();
    await boards;
  });

  it("reports a first kind that fails, and waits again the next time", async () => {
    const { asked, index } = typeIndex();
    const queued = withQueuedRegistrations(index, signal);
    for (const attempt of [0, 1]) {
      const result = queued.register("image", library);
      await vi.waitFor(() => expect(asked).toHaveLength(attempt + 1));
      asked[attempt].fail();
      await expect(result).rejects.toThrow("412");
    }
  });

  it("hands on what a server that registers by itself has to be told, for every kind", async () => {
    const hint = { links: [] };
    const queued = withQueuedRegistrations({ register: async () => hint } as unknown as Parameters<typeof withQueuedRegistrations>[0], signal);
    for (const kind of ["image", "video"]) expect(await queued.register(kind, library)).toBe(hint);
  });

  it("starts nothing more once the copiers have stopped", async () => {
    const { asked, index } = typeIndex();
    const stop = new AbortController();
    const queued = withQueuedRegistrations(index, stop.signal);
    const first = queued.register("image", library);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0].finish();
    await first;
    stop.abort();
    await queued.register("video", library);
    await new Promise((resolve) => setTimeout(resolve));
    expect(asked).toHaveLength(1);
  });
});
