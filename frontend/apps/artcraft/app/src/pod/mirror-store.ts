import { checkOwnerOnly, checkOwnerOnlyAuto, checkPresetAccess } from "@jeswr/pod-access";
import { accessModel } from "@jeswr/pod-access/requests-solid";
import { type ExposureCheck, exposureFromOwnerOnly } from "@jeswr/pod-media-store";
import { openProjectDocumentStore } from "@jeswr/pod-media-store/documents";
import { createTypeIndex } from "@jeswr/pod-type-index";
import { createPodClient } from "@jeswr/storage-client";
import { asPodStorePort, type CreativeAssetStore, type MirrorJournal, type OpenDocumentsResult, type OpenStore, openCreativeAssetStore } from "@storyteller/pod-mirror";

/** The WebID's profile document: any URL inside the storage will do for discovery. */
export function profileDocumentOf(webId: string): string {
  const url = new URL(webId);
  url.hash = "";
  return url.href;
}

type Storage = Parameters<typeof checkOwnerOnly>[0]["storage"];
const CLOSED_ABOVE_MS = 5 * 60_000;
type SignedInAbove = NonNullable<Parameters<typeof checkOwnerOnlyAuto>[0]["signedInAbove"]>;

/**
 * Whether only the person can read a container, on pods with either kind of access rules.
 *
 * Some servers (Community Solid Server 7.2) advertise no access-control model in their
 * capabilities, and the owner-only check then answers "unsupported-model" for every user. The
 * SDK's own detector (`accessModel`, from the resource's `acl` link and the access document it
 * names) says WAC or ACP, once per opened store. WAC is handed to the check as the storage's
 * model. Everything else goes to the SDK's self-detecting check, which reads the ACP dialect from
 * each access document and answers "undecided" (here "unknown", so the person's per-container
 * confirmation applies) when that does not settle it. Nothing is parsed here.
 *
 * With ACP a rule in a folder above the pod reaches into it, where the person cannot see it. That is
 * asked twice: as a stranger (`anonymousFetch`) and as somebody signed in (`signedInAbove`).
 */
export function ownerOnlyExposure(deps: { storage: Storage; podFetch: typeof fetch; signedInAbove: SignedInAbove; ownerWebId: string; signal: AbortSignal }): ExposureCheck {
  const { storage, podFetch, ownerWebId } = deps;
  let closedUntil = 0;
  /** "closed" holds for some minutes: it is asked about before every write. No other answer is kept. */
  const signedInAbove: SignedInAbove = async (root, signal) => {
    if (Date.now() < closedUntil) return "closed";
    const answer = await deps.signedInAbove(root, signal);
    if (answer === "closed") closedUntil = Date.now() + CLOSED_ABOVE_MS;
    return answer;
  };
  const advertised = storage.features.accessControl;
  const model = advertised.state === "available" ? advertised.detail.model : undefined;
  let detected: Promise<Storage | null> | undefined;
  /** The storage as the WAC check needs it, or null when the pod does not use WAC. */
  const asWac = (signal: AbortSignal): Promise<Storage | null> => {
    if (model === "wac") return Promise.resolve(storage);
    if (model === "acp") return Promise.resolve(null);
    detected ??= accessModel({ fetch: podFetch, storage: storage.root, signal }).then(
      (found) => {
        if (found !== "wac") return null;
        const features = { ...storage.features, accessControl: { ...advertised, state: "available" as const, detail: { model: "wac" as const } } };
        return new Proxy(storage, { get: (target, property, receiver) => (property === "features" ? features : Reflect.get(target, property, target === receiver ? target : receiver)) });
      },
      (error) => {
        detected = undefined; // a failed detection is not remembered
        throw error;
      },
    );
    return detected;
  };
  return exposureFromOwnerOnly(async (url, probeSignal, question) => {
    const signal = probeSignal ?? deps.signal;
    const wac = await asWac(signal);
    if (wac) return checkOwnerOnly({ storage: wac, url, ownerWebId, signal, ...question });
    return checkOwnerOnlyAuto({ storage, url, ownerWebId, signal, publicFetch: anonymousFetch, signedInAbove, ...question });
  });
}

/**
 * Lets the Type Index create its documents on a pod whose server reports nobody's access
 * (Community Solid Server with ACP): the same check, asked about what a new document in the
 * container would get, and whether access rules already wait for the named private document. Only
 * a clear "private" counts; the person's confirmation of a folder does not.
 */
const ownerOnlyInside =
  (exposure: ExposureCheck, storage: Storage, ownerWebId: string) =>
  async (container: string, signal: AbortSignal, document?: string): Promise<boolean> =>
    (await exposure(container, signal, { forNewMember: true })) === "private" &&
    (document === undefined || (await checkPresetAccess({ storage, url: document, ownerWebId, acpDialect: "detect", signal })));

/** Asks the pod what a stranger gets: no session, and no cookies the webview may hold for the pod. */
const anonymousFetch: typeof fetch = (input, init) => globalThis.fetch(input, { ...init, credentials: "omit" });

/** The board and scene copiers' store opener (design phase 3, step 2). */
export type OpenDocuments = (signal: AbortSignal) => Promise<OpenDocumentsResult>;

export interface PodStoresDeps {
  /** The session's authenticated `fetch` right now, or null without a session. */
  podFetch: () => typeof fetch | null;
  /** What the folder above the pod gives any signed-in account (`PodSession.accessAboveStorage`). */
  signedInAbove: SignedInAbove;
  webId: string;
  journal: MirrorJournal;
  /** Whether the person confirmed a container whose exposure cannot be determined (asked per container). */
  allowUnknownExposureFor: (containerUrl: string) => boolean;
}

export interface PodStores {
  /** The asset mirror's store. */
  openStore: OpenStore;
  /** A store opener for one copier of project documents. Each copier asks for its own. */
  documentsOpener(open?: typeof openProjectDocumentStore): OpenDocuments;
}

/**
 * The stores of the copiers that run side by side (assets, boards, scenes), over one set-up of the pod:
 * finding its storage, reading the Type Index, and finding or making the library take many requests,
 * and copiers that each did them raced each other to make the same folders and documents.
 *
 * - The mirror gets a new set-up each time it asks, because it asks again only when something changed;
 *   it joins one that is still being opened with the same session `fetch`.
 * - A copier of documents takes the latest set-up, and a new one when it comes back from the one it has.
 * - A set-up is requested through the `fetch` the session had when it began, and is not handed out once
 *   that changed or it failed. It is cancelled when everyone who asked for it has stopped.
 *
 * Shared are where things are, never whether they are private: the media store asks before it writes, as
 * its own time limit says, and the document store before every write.
 */
export function createPodStores(deps: PodStoresDeps): PodStores {
  let latest: PodSetup | null = null;
  const begin = (sessionFetch: typeof fetch, allowUnknownExposureFor: PodStoresDeps["allowUnknownExposureFor"]): PodSetup => {
    const setup = new PodSetup(sessionFetch, { ...deps, allowUnknownExposureFor });
    latest = setup;
    return setup;
  };

  return {
    async openStore(signal, { allowUnknownExposureFor }) {
      const sessionFetch = deps.podFetch();
      if (!sessionFetch) return { ok: false, reason: "failed" };
      const setup = latest?.opening && latest.isFor(sessionFetch) ? latest : begin(sessionFetch, allowUnknownExposureFor);
      const opened = await setup.open(signal);
      if (!opened.ok) return opened;
      const { media, storage } = opened;
      return { ok: true, store: { ...asPodStorePort(media, storage.root), ensureLibrary: (ensureSignal) => setup.ensureLibrary(media, ensureSignal), refusedSignIn: () => setup.refused } };
    },

    documentsOpener(open = openProjectDocumentStore) {
      let had: PodSetup | null = null;
      return async (signal) => {
        const sessionFetch = deps.podFetch();
        if (!sessionFetch) return { ok: false, reason: "failed" };
        const setup = latest && latest !== had && latest.isFor(sessionFetch) ? latest : begin(sessionFetch, deps.allowUnknownExposureFor);
        had = setup;
        const opened = await setup.open(signal);
        return opened.ok ? setup.documents(opened, signal, deps.allowUnknownExposureFor, open) : opened;
      };
    },
  };
}

interface OpenedSetup {
  ok: true;
  storage: Storage;
  typeIndex: ReturnType<typeof createTypeIndex>;
  exposure: ExposureCheck;
  media: CreativeAssetStore;
}
type SetupFailure = { ok: false; reason: "offline" | "failed" | "refused" };
type EnsuredLibrary = Awaited<ReturnType<CreativeAssetStore["ensureLibrary"]>>;

/**
 * One set-up of the pod, from the session's authenticated `fetch` and nothing else: pod client, Type
 * Index, the media store with the creative-assets model, the durable delete journal (this WebID's and
 * this storage's entries only), and the read-only owner-only probe for the exposure check.
 */
class PodSetup {
  /**
   * A 401 means the pod did not read a request as the person: their sign-in was refused, or it went out
   * without credentials (the session could not tell that the URL is in their pod).
   */
  refused = false;
  /** Whether the request that ended last got an answer: a pod that answers with errors is not "not answering". One still under way says nothing yet. */
  private answered = false;
  /** Still being opened. */
  opening = true;
  private failed = false;
  private readonly cancel = new AbortController();
  private users = 0;
  private readonly opened: Promise<OpenedSetup | SetupFailure>;
  private ensuring: Promise<EnsuredLibrary> | null = null;

  constructor(
    private readonly sessionFetch: typeof fetch,
    deps: PodStoresDeps,
  ) {
    this.opened = this.run(deps).then((result) => {
      this.opening = false;
      this.failed = !result.ok;
      return result;
    });
  }

  /** Whether someone with this session `fetch` may still be given this set-up. */
  isFor(sessionFetch: typeof fetch): boolean {
    return this.sessionFetch === sessionFetch && !this.failed && !this.cancel.signal.aborted;
  }

  open(signal: AbortSignal): Promise<OpenedSetup | SetupFailure> {
    this.users++;
    const leave = () => {
      if (--this.users === 0) this.cancel.abort(signal.reason);
    };
    if (signal.aborted) leave();
    else signal.addEventListener("abort", leave, { once: true });
    return untilAborted(this.opened, signal).catch(() => ({ ok: false, reason: "failed" }));
  }

  /** Finds or makes the library, and says who can read it. Those who ask at the same time get one answer; it is not kept. */
  ensureLibrary(media: CreativeAssetStore, signal?: AbortSignal): Promise<EnsuredLibrary> {
    const ensured = (this.ensuring ??= media.ensureLibrary({ signal: this.cancel.signal }).finally(() => {
      this.ensuring = null;
    }));
    return signal ? untilAborted(ensured, signal) : ensured;
  }

  /**
   * The project document store inside the library. It checks the library and its projects container before
   * every write; a container whose exposure cannot be determined is written only when the person confirmed it.
   */
  async documents({ media, storage, typeIndex, exposure }: OpenedSetup, signal: AbortSignal, allowUnknownExposureFor: PodStoresDeps["allowUnknownExposureFor"], open: typeof openProjectDocumentStore): Promise<OpenDocumentsResult> {
    try {
      let libraryUrl = media.library;
      if (!libraryUrl) {
        const ensured = await this.ensureLibrary(media, signal);
        if (!ensured.ok) return { ok: false, reason: this.refused ? "refused" : ensured.error.kind === "offline" ? "offline" : "failed" };
        libraryUrl = ensured.value.url;
      }
      if (!libraryUrl) return { ok: false, reason: this.refused ? "refused" : "failed" };
      const documents = open({ storage, typeIndex, exposure, allowUnknownExposureFor, libraryUrl });
      return documents.ok ? { ok: true, store: documents.value, storageRoot: storage.root } : { ok: false, reason: "failed" };
    } catch {
      return this.unanswered(signal);
    }
  }

  private async run({ webId, journal, signedInAbove, allowUnknownExposureFor }: PodStoresDeps): Promise<OpenedSetup | SetupFailure> {
    const { signal } = this.cancel;
    const podFetch: typeof fetch = async (input, init) => {
      const response = await this.sessionFetch(input, init).catch((error: unknown) => {
        this.answered = false;
        throw error;
      });
      this.answered = true;
      if (response.status === 401) this.refused = true;
      return response;
    };
    try {
      const { storage, features } = await createPodClient({ fetch: podFetch, storage: profileDocumentOf(webId), signal });
      const exposure = ownerOnlyExposure({ storage, podFetch, signedInAbove, ownerWebId: webId, signal });
      const typeIndex = withQueuedRegistrations(createTypeIndex({ storage, features, profile: webId, fetch: podFetch, ownerOnlyInside: ownerOnlyInside(exposure, storage, webId) }), signal);
      const opened = await openCreativeAssetStore({
        storage,
        features,
        typeIndex,
        exposure,
        // Pending deletes of copies a record pairs with are stopped by the mirror's own veto (`resumePending`).
        journal: journal.deletesFor(webId, storage.root),
        allowUnknownExposureFor,
        signal,
      });
      if (opened.ok) return { ok: true, storage, typeIndex, exposure, media: opened.value };
      if (this.refused) return { ok: false, reason: "refused" };
      return { ok: false, reason: opened.error.kind === "offline" ? "offline" : "failed" };
    } catch {
      return this.unanswered(signal);
    }
  }

  private unanswered(signal: AbortSignal): SetupFailure {
    if (signal.aborted) return { ok: false, reason: "failed" };
    return { ok: false, reason: this.refused ? "refused" : this.answered ? "failed" : "offline" };
  }
}

type TypeIndex = ReturnType<typeof createTypeIndex>;

/**
 * Registrations in the Type Index, one at a time: each reads and rewrites the same documents, so two at
 * once refuse each other.
 *
 * A folder is registered once for every kind of thing in it, about ten requests each. Whoever registers
 * it waits for the first, which is all it takes to find the folder again, and the other kinds follow
 * behind. One that fails or is cut short is made up for by the media store, which registers a library it
 * finds for the kinds it lacks before the first write.
 */
export function withQueuedRegistrations(typeIndex: TypeIndex, signal: AbortSignal): TypeIndex {
  const findable = new Set<string>();
  let last: Promise<unknown> = Promise.resolve();
  return {
    ...typeIndex,
    register(classIri, location, options) {
      const container = "container" in location ? location.container : undefined;
      const behind = container !== undefined && findable.has(container);
      const work = last.then(() => {
        if (behind) signal.throwIfAborted();
        return typeIndex.register(classIri, location, behind ? { ...options, signal } : options);
      });
      last = work.catch(() => undefined);
      if (behind) return Promise.resolve(undefined);
      return work.then((hint) => {
        // A hint is for the server to register it by, when the folder is made: nothing is registered yet.
        if (hint === undefined && container !== undefined) findable.add(container);
        return hint;
      });
    },
  };
}

/** Settles as `work` does, or rejects as soon as `signal` aborts; the work goes on for the others who wait. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
