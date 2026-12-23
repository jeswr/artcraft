// AUTHORED-BY Claude Opus 5.6
import type { PodAsset } from "@storyteller/pod-gallery";
import type { HostedRelay, ImportOptions, ImportPreview, RelayResult, HostedItem } from "@storyteller/pod-relay";
import type { ExternalMediaTarget } from "@storyteller/ui-moodboard";
import { describe, expect, it, vi } from "vitest";
import { type AddState, startAdding } from "./board-add";

const target = (name: string, kind: "image" | "video" = "image") => ({ kind, name }) as unknown as ExternalMediaTarget;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const preview = (name: string, over: Partial<ImportPreview> = {}): ImportPreview => ({ kind: "image", size: 10, contentType: "image/png", name, ...over });
const names = (state: AddState) => state.rows.map((row) => row.status);

/** A relay that asks about each file unless it is in `known`, and records what was sent. */
function world(options: { known?: string[]; previews?: Record<string, Partial<ImportPreview>>; hold?: Promise<void> } = {}) {
  const sent: string[] = [];
  let most = 0;
  let now = 0;
  const relay = {
    import: vi.fn(async (asset: PodAsset, { confirm, onStage, signal }: ImportOptions): Promise<RelayResult<HostedItem>> => {
      const name = asset.name!;
      const value: HostedItem = { mediaToken: `m_${name}`, url: `https://cdn.example/${name}`, kind: "image" };
      if (options.known?.includes(name)) return { ok: true, value };
      if (!(await confirm(preview(name, options.previews?.[name])))) return { ok: false, error: signal?.aborted ? "aborted" : "declined" };
      onStage?.("uploading");
      most = Math.max(most, ++now);
      sent.push(name);
      await options.hold;
      now--;
      if (signal?.aborted) return { ok: false, error: "upload-may-finish" };
      return { ok: true, value };
    }),
  } as unknown as HostedRelay & { import: ReturnType<typeof vi.fn> };
  const added: string[] = [];
  let state!: AddState;
  const start = (targets: ExternalMediaTarget[]) =>
    startAdding(targets, {
      openRelay: async () => relay,
      asset: async (t) => {
        const { name } = t as unknown as { name: string };
        return name === "gone" ? { ok: false, note: "No longer on your pod", again: false } : { ok: true, value: { name } as PodAsset, library: {} as never };
      },
      added: (_t, item) => added.push(item.mediaToken),
      onState: (next) => { state = next; },
    });
  return { start, relay, sent, added, state: () => state, most: () => most };
}

describe("startAdding", () => {
  it("asks once for everything it will send, sends nothing before the answer, then one file at a time", async () => {
    const w = world({ known: ["c"] });
    const run = w.start(["a", "b", "c", "gone"].map((n) => target(n)));
    await settle();
    expect(w.state().phase).toBe("asking");
    expect(names(w.state())).toEqual(["asking", "asking", "added", "unavailable"]);
    expect(w.state().rows[0]).toMatchObject({ preview: { name: "a", size: 10, contentType: "image/png" } });
    // The one already in the library is paired without being sent or asked about.
    expect(w.state().rows[2]).toEqual({ status: "added", sent: false, name: "c" });
    expect(w.added).toEqual(["m_c"]);
    expect(w.sent).toEqual([]);
    run.answer(true);
    await settle();
    expect(w.sent).toEqual(["a", "b"]);
    expect(w.most()).toBe(1);
    expect(w.added).toEqual(["m_c", "m_a", "m_b"]);
    expect(w.state().phase).toBe("finished");
  });

  it("sends nothing on no, or when stopped at the question", async () => {
    for (const end of ["no", "stop"] as const) {
      const w = world();
      const run = w.start([target("a"), target("b")]);
      await settle();
      if (end === "no") run.answer(false);
      else run.stop();
      await settle();
      expect(w.sent).toEqual([]);
      expect(w.added).toEqual([]);
      expect(w.state().phase).toBe("finished");
      expect(names(w.state())).toEqual(["failed", "failed"]);
    }
  });

  it("stopped during an upload: says that file may still arrive, and sends no other", async () => {
    let let_go!: () => void;
    const w = world({ hold: new Promise((resolve) => (let_go = resolve)) });
    const run = w.start([target("a"), target("b")]);
    await settle();
    run.answer(true);
    await settle();
    run.stop();
    let_go();
    await settle();
    expect(w.sent).toEqual(["a"]);
    expect(w.state().rows).toEqual([
      { status: "failed", error: "upload-may-finish", name: "a" },
      { status: "failed", error: "aborted", name: "b" },
    ]);
  });

  it("goes on to the next file when the board could not take one", async () => {
    const w = world();
    vi.spyOn(w.added, "push").mockImplementationOnce(() => { throw new Error("full"); });
    const run = w.start([target("a"), target("b")]);
    await settle();
    run.answer(true);
    await settle();
    expect(names(w.state())).toEqual(["added", "added"]);
    expect(w.added).toEqual(["m_b"]);
  });

  it("refuses bytes of another kind than the board item, without asking", async () => {
    const w = world({ previews: { a: { kind: "video", contentType: "video/mp4" } } });
    w.start([target("a")]);
    await settle();
    expect(w.state()).toMatchObject({ phase: "finished", rows: [{ status: "failed", error: "unsupported-type" }] });
    expect(w.sent).toEqual([]);
  });

  it("asks again for the rest when the files so far are large, instead of holding them all", async () => {
    const big = { size: 150 * 1024 * 1024 };
    const w = world({ previews: { a: big, b: big, c: big } });
    const run = w.start(["a", "b", "c"].map((n) => target(n)));
    await settle();
    expect(names(w.state())).toEqual(["asking", "asking", "waiting"]);
    run.answer(true);
    await settle();
    expect(w.sent).toEqual(["a", "b"]);
    expect(w.state().phase).toBe("asking");
    expect(names(w.state())).toEqual(["added", "added", "asking"]);
    run.answer(true);
    await settle();
    expect(w.sent).toEqual(["a", "b", "c"]);
  });
});
