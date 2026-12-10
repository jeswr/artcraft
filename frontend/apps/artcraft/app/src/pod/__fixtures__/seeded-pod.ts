import { createTypeIndex } from "@jeswr/pod-type-index";
import { createMemoryJournal, type ExposureCheck } from "@jeswr/pod-media-store";
import { createMemoryStorage } from "@jeswr/storage-client/memory";
import { openCreativeAssetStore } from "@storyteller/pod-mirror";
import { HTTP_POD_ROOT, httpPod } from "./http-pod";

// A pod served over HTTP (see `http-pod.ts`), seeded with the SDK's own store, for request-count tests.

/** A PNG header with a real IHDR (16x16), enough for the store's type check. */
function png(seed: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0]);
  for (let i = 29; i < 40; i++) bytes[i] = (seed * 31 + i) & 0xff;
  return bytes;
}

export const WEB_ID = `${HTTP_POD_ROOT}profile/card#me`;

async function seedProfile(storage: ReturnType<typeof createMemoryStorage>, typeIndex: string | null) {
  const links = typeIndex ? `<${WEB_ID}> <http://www.w3.org/ns/solid/terms#publicTypeIndex> <${typeIndex}>.` : "";
  await storage.write(`${HTTP_POD_ROOT}profile/card`, `<${WEB_ID}> a <http://xmlns.com/foaf/0.1/Person>. ${links}`, { contentType: "text/turtle", ifMatch: "*" });
}

export async function scenario(kind: "empty" | "index-only" | "populated", count = 3, monthOf: (n: number) => number = () => 5) {
  const data = createMemoryStorage({ protocol: "solid", root: HTTP_POD_ROOT });
  const indexUrl = `${HTTP_POD_ROOT}settings/publicTypeIndex.ttl`;
  await seedProfile(data, kind === "index-only" ? indexUrl : null);
  if (kind === "index-only") {
    await data.write(indexUrl, `<> a <http://www.w3.org/ns/solid/terms#TypeIndex>, <http://www.w3.org/ns/solid/terms#ListedDocument>.`, { contentType: "text/turtle", ifMatch: "*" });
  }
  if (kind === "populated") {
    const typeIndex = createTypeIndex({ storage: data, features: data.features, profile: WEB_ID });
    {
      const exposure: ExposureCheck = async () => "private";
      const writer = await openCreativeAssetStore({ storage: data, features: data.features, typeIndex, exposure, journal: createMemoryJournal() });
      if (!writer.ok) throw new Error(`seed store did not open: ${writer.error.kind}`);
      for (let n = 1; n <= count; n++) {
        const put = await writer.value.put({
          bytes: new Blob([png(n)]),
          contentType: "image/png",
          extension: ".png",
          createdAt: new Date(Date.UTC(2026, monthOf(n), 1, 10, 0, n)),
          description: { kind: "image", name: `Item ${n}`, dateCreated: new Date(Date.UTC(2026, monthOf(n), 1, 10, 0, n)) },
        });
        if (!put.ok) throw new Error(`seed put failed: ${put.error.kind}`);
      }
    }
  }
  return httpPod(data);
}

