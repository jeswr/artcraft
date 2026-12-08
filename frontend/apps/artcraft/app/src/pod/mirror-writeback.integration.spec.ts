// @vitest-environment node
import { createTypeIndex } from "@jeswr/pod-type-index";
import type { StorageClient } from "@jeswr/storage-client";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import { asPodStorePort, createMemoryMirrorJournal, openCreativeAssetStore, PodMirror } from "@storyteller/pod-mirror";
import { Parser, type Quad } from "n3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT, fakeBytes, fakeEvents, fakeHosted, fakeNetwork, fakeSession, hostedFile } from "../../../../../libs/pod-mirror/src/lib/testing";
import { editAssetDescription } from "./mirror-description-edit";

/**
 * The real mirror, the real store and model and the app's own description editor, over a memory
 * pod: what a rename in ArtCraft does to a description another app has also written to.
 */
const ROOT = "https://pod.example/alice/";
const WEB_ID = `${ROOT}profile/card#me`;
const FOREIGN = `
<#it> <https://other.example/ns#rating> 5.
<https://other.example/x> <https://other.example/ns#about> "kept".
<https://other.example/x> <https://other.example/ns#mentions> <#it>.
`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-10T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const settle = async (mirror: PodMirror) => {
  await vi.advanceTimersByTimeAsync(0);
  await mirror.idle();
  await vi.advanceTimersByTimeAsync(0);
  await mirror.idle();
};

const quadSet = (url: string, turtle: string): Set<string> =>
  new Set(new Parser({ baseIRI: url }).parse(turtle).map((q: Quad) => `${q.subject.value} ${q.predicate.value} ${q.object.termType}:${q.object.value}`));

const NAME = "https://schema.org/name";

async function harness() {
  const storage: StorageClient = createMemoryStorage({ protocol: "solid", root: ROOT });
  await storage.write(`${ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>.`, { contentType: "text/turtle", ifMatch: "*" });
  const journal = createMemoryMirrorJournal();
  const file = hostedFile(1, { maybe_title: "Fox" });
  const hosted = fakeHosted([file]);
  const events = fakeEvents();
  const mirror = new PodMirror({
    account: ACCOUNT,
    journal,
    hosted,
    fetchPublicBytes: fakeBytes(hosted).fetch,
    session: fakeSession(),
    network: fakeNetwork(),
    events,
    random: () => 0.5,
    editDescription: editAssetDescription,
    openStore: async (signal, options) => {
      const opened = await openCreativeAssetStore({
        storage,
        features: storage.features,
        typeIndex: createTypeIndex({ storage, features: storage.features, profile: WEB_ID }),
        exposure: async () => "private",
        journal: journal.deletesFor(WEB_ID, ROOT),
        allowUnknownExposureFor: options.allowUnknownExposureFor,
        signal,
      });
      return opened.ok ? { ok: true, store: asPodStorePort(opened.value, ROOT) } : { ok: false, reason: "failed" };
    },
  });
  await mirror.start();
  await mirror.enqueue(file.token);
  await settle(mirror);
  const state = mirror.stateOf(file.token);
  if (state?.kind !== "saved") throw new Error("not saved");
  const url = state.descriptionUrl;
  const read = async () => (await storage.read(url)).text();
  const append = async (turtle: string) => storage.write(url, `${await read()}\n${turtle}\n`, { contentType: "text/turtle", ifMatch: "*" });
  const rename = (title: string) => {
    hosted.files.set(file.token, { ...file, maybe_title: title });
    events.emit({ type: "edited", token: file.token });
  };
  return { storage, hosted, mirror, file, url, read, append, rename };
}

describe("a rename reaches a description another app has written to", () => {
  it("changes the name and keeps every other statement, on the item, on other subjects and the links to it", async () => {
    const h = await harness();
    await h.append(FOREIGN);
    const before = quadSet(h.url, await h.read());
    h.rename("Red fox");
    await settle(h.mirror);
    const after = quadSet(h.url, await h.read());
    const nameQuads = (set: Set<string>) => [...set].filter((q) => q.includes(` ${NAME} `));
    expect(nameQuads(before)).toEqual([`${h.url}#it ${NAME} Literal:Fox`]);
    expect(nameQuads(after)).toEqual([`${h.url}#it ${NAME} Literal:Red fox`]);
    for (const quad of before) if (!nameQuads(before).includes(quad)) expect(after).toContain(quad);
    expect(after.size).toBe(before.size);
    expect(h.mirror.stateOf(h.file.token)).toMatchObject({ kind: "saved" });
    expect(h.mirror.stateOf(h.file.token)).not.toHaveProperty("updateFailed");
  });

  it("shows a description the editor refuses as such, leaves the pod untouched and does not try again", async () => {
    const h = await harness();
    // Two names on the item: which one a rename would change is not knowable.
    await h.append(`<#it> <${NAME}> "Another name".`);
    const body = await h.read();
    h.rename("Red fox");
    await settle(h.mirror);
    expect(h.mirror.stateOf(h.file.token)).toMatchObject({ kind: "saved", updateFailed: "edit-refused" });
    expect(await h.read()).toBe(body);
    const writes = vi.spyOn(h.storage, "write");
    // The daily check of the library may look items up in a batch; an update attempt reads the item on its own.
    const attempts = () => h.hosted.calls.filter((call) => call.startsWith("file:")).length;
    const lookups = attempts();
    await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
    await settle(h.mirror);
    expect(writes).not.toHaveBeenCalled();
    expect(attempts()).toBe(lookups);
  });

  it("writes nothing to the pod for a rename that changed nothing", async () => {
    const h = await harness();
    const body = await h.read();
    const writes = vi.spyOn(h.storage, "write");
    h.rename("Fox");
    await settle(h.mirror);
    expect(writes).not.toHaveBeenCalled();
    expect(await h.read()).toBe(body);
  });
});
