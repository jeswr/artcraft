// AUTHORED-BY Claude Opus 5.6
import type { HostedItem, HostedRelay, ImportPreview, ImportStage, RelayErrorKind } from "@storyteller/pod-relay";
import type { ExternalMediaTarget } from "@storyteller/ui-moodboard";
import type { BoardStills } from "./board-stills";

/**
 * "Add to ArtCraft library" for the pod pictures and videos of a board. Every file goes through
 * `HostedRelay.import`, one at a time. The relay reads and checks each file and then asks: the
 * questions are gathered, so the person answers once for a list that shows exactly what will be
 * sent (name, type and size). A file already in their library is paired at once and never sent.
 */
export type AddRow =
  | { status: "waiting" }
  | { status: "checking" }
  /** Read and checked: shown to the person, not sent. */
  | { status: "asking"; preview: ImportPreview }
  | { status: "working"; preview: ImportPreview; stage: ImportStage }
  /** `sent`: uploaded now; false when it was in the library already. */
  | { status: "added"; sent: boolean; name: string | null }
  | { status: "failed"; error: RelayErrorKind; name: string | null }
  | { status: "unavailable"; note: string };

export interface AddState {
  /** `checking`: reading the files. `asking`: the person's turn. `adding`: uploading. `finished`: nothing left to do. */
  readonly phase: "checking" | "asking" | "adding" | "finished";
  readonly rows: readonly AddRow[];
}

/** Files read and waiting for the answer are held in memory: past this, the rest are asked about afterwards. */
export const MAX_HELD_BYTES = 200 * 1024 * 1024;

export interface AddRun {
  /** The person's answer to the list on screen. */
  answer(yes: boolean): void;
  /** Stops: nothing more is sent. An upload already under way may still arrive. */
  stop(): void;
}

export function startAdding(
  targets: readonly ExternalMediaTarget[],
  deps: {
    openRelay(): Promise<HostedRelay>;
    asset: BoardStills["asset"];
    /** A file is in the library: the board item becomes an ordinary one. */
    added(target: ExternalMediaTarget, item: HostedItem): void;
    onState(state: AddState): void;
  },
): AddRun {
  const rows: AddRow[] = targets.map(() => ({ status: "waiting" }));
  const abort = new AbortController();
  const { signal } = abort;
  let phase: AddState["phase"] = "checking";
  let decide: ((yes: boolean) => void) | null = null;
  const publish = () => deps.onState({ phase, rows: [...rows] });
  const set = (index: number, row: AddRow) => {
    rows[index] = row;
    publish();
  };

  interface Held {
    index: number;
    answer(yes: boolean): void;
    done: Promise<void>;
  }

  /** Reads and checks one file. Answers the held question, or null when the file needs none. */
  const prepare = async (index: number, relay: HostedRelay): Promise<Held | null> => {
    const target = targets[index]!;
    set(index, { status: "checking" });
    const found = await deps.asset(target, signal);
    if (signal.aborted) return null;
    if (!found.ok) {
      set(index, { status: "unavailable", note: found.note });
      return null;
    }
    const name = found.value.name;
    let preview: ImportPreview | null = null;
    let sent = false;
    let answer: (yes: boolean) => void = () => undefined;
    let wrongKind = false;
    let askedNow: () => void = () => undefined;
    const asked = new Promise<true>((resolve) => (askedNow = () => resolve(true)));
    const done = relay
      .import(found.value, {
        signal,
        confirm: (shown) => {
          // The bytes decide the kind; a board item stays what the board says it is.
          if (shown.kind !== target.kind) {
            wrongKind = true;
            return false;
          }
          preview = shown;
          set(index, { status: "asking", preview: shown });
          askedNow();
          return new Promise<boolean>((resolve) => (answer = resolve));
        },
        onStage: (stage) => {
          if (stage === "uploading") sent = true;
          if (preview && rows[index]!.status === "working") set(index, { status: "working", preview, stage });
        },
      })
      .catch(() => ({ ok: false as const, error: "unexpected" as const }))
      .then((result) => {
        if (result.ok) {
          try {
            deps.added(target, result.value);
          } catch {
            // The file is in the library whatever the board made of it: say so, and go on.
          }
          set(index, { status: "added", sent, name: preview?.name ?? name });
        } else set(index, { status: "failed", error: wrongKind ? "unsupported-type" : result.error, name: preview?.name ?? name });
      });
    const waits = await Promise.race([asked, done.then(() => false as const)]);
    return waits ? { index, answer: (yes) => answer(yes), done } : null;
  };

  const run = async () => {
    publish();
    let relay: HostedRelay;
    try {
      relay = await deps.openRelay();
    } catch {
      rows.forEach((_, index) => (rows[index] = { status: "failed", error: "not-signed-in", name: null }));
      phase = "finished";
      return publish();
    }
    let next = 0;
    while (next < targets.length && !signal.aborted) {
      phase = "checking";
      const held: Held[] = [];
      let bytes = 0;
      while (next < targets.length && bytes < MAX_HELD_BYTES && !signal.aborted) {
        const question = await prepare(next++, relay);
        if (!question) continue;
        held.push(question);
        const row = rows[question.index]!;
        bytes += row.status === "asking" ? row.preview.size : 0;
      }
      if (held.length === 0) continue;
      let yes = false;
      if (!signal.aborted) {
        phase = "asking";
        publish();
        yes = await new Promise<boolean>((resolve) => (decide = resolve));
        decide = null;
      }
      if (yes) phase = "adding";
      for (const question of held) {
        const row = rows[question.index]!;
        const go = yes && !signal.aborted;
        if (go && row.status === "asking") set(question.index, { status: "working", preview: row.preview, stage: "starting" });
        question.answer(go);
        await question.done;
      }
      if (!yes) break;
    }
    // Stopped before they were reached.
    rows.forEach((row, index) => {
      if (row.status === "waiting" || row.status === "checking") rows[index] = { status: "failed", error: signal.aborted ? "aborted" : "declined", name: null };
    });
    phase = "finished";
    publish();
  };
  void run();

  return {
    answer: (yes) => decide?.(yes),
    stop() {
      abort.abort();
      decide?.(false);
    },
  };
}
