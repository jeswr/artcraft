// @vitest-environment node
import type { PodSession } from "@storyteller/pod-session";
import { expect, it } from "vitest";
import { scenario, WEB_ID } from "./__fixtures__/seeded-pod";
import { createPodReader } from "./pod-reader";

it.each(["before", "during"])("a scene picker reopened after cancellation %s the first read still sees the library", async (when) => {
  const pod = await scenario("populated", 1);
  const session = { getBackgroundFetch: () => pod.fetch } as unknown as PodSession;
  const reader = createPodReader(session, WEB_ID);
  const first = new AbortController();
  // StrictMode can run cleanup even before the dynamically imported reader is ready.
  if (when === "before") first.abort();
  const closing = reader.open(first.signal).catch(() => undefined);
  first.abort();
  const reopened = reader.open(new AbortController().signal);
  await closing;
  const { store } = await reopened;
  expect(await store?.list()).toMatchObject({ ok: true });
  expect(pod.requests.every(({ method }) => ["GET", "HEAD", "OPTIONS"].includes(method))).toBe(true);
});
