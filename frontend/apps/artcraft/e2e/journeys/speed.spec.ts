// AUTHORED-BY Claude Opus 5.6
import { appendFileSync } from "node:fs";
import { type ArtCraft } from "../support/artcraft.js";
import { expect, test } from "../support/fixtures.js";
import type { PodRequest } from "../support/front.js";

/** With a far away provider every request is a wait, so none may be sent for nothing. */
test("ArtCraft sets a new pod up without asking twice, and saves pictures to it", async ({ artcraft, account, suite }) => {
  const { podRequests } = suite.front;
  const steps: [string, () => Promise<void>][] = [
    ["connect", async () => {
      await artcraft.connect();
      await artcraft.expectReady();
    }],
    ["first picture", () => save(artcraft, 1)],
    ["next picture", () => save(artcraft, 2)],
    ["open again", async () => {
      await artcraft.shell.launch();
      await artcraft.expectSaved(2);
    }],
  ];
  const all: PodRequest[] = [];
  for (const [step, take] of steps) {
    const [first, began] = [podRequests.length, Date.now()];
    await take();
    const requests = podRequests.slice(first);
    note(step, requests, began);
    all.push(...requests);
  }

  const own = all.filter(({ path, method }) => method !== "OPTIONS" && new RegExp(`^/${account.name}/(settings|creative-assets)/`).test(path));
  expect(own.filter(({ signed }) => !signed), "asked for the artist's own files as a stranger").toEqual([]);
  const writes = all.filter(({ method }) => method === "PUT");
  expect(writes.filter(({ status }) => status >= 400), "writes the pod refused").toEqual([]);
  const made = writes.filter(({ status }) => status === 201).map(({ path }) => path);
  expect(made.length).toBeGreaterThan(0);
  expect(made).toEqual([...new Set(made)]);
});

async function save(artcraft: ArtCraft, count: number): Promise<void> {
  await artcraft.createImage(`lighthouse ${count}`);
  await artcraft.expectSaved(count);
}

/** What each step cost, for a person who measures (`E2E_REQUEST_LOG`, a file to add to). */
function note(step: string, requests: PodRequest[], began: number): void {
  const file = process.env.E2E_REQUEST_LOG;
  if (!file) return;
  const lines = requests.map(({ from, to, method, path, status, signed }) => `${from - began}\t${to && to - from}\t${method}\t${status}\t${signed ? "signed" : "-"}\t${path}`);
  appendFileSync(file, [`# ${step}: ${requests.length} requests, ${((Date.now() - began) / 1000).toFixed(1)} s`, ...lines, ""].join("\n"));
}
