// AUTHORED-BY Claude Opus 5.6
import { ERROR_TEXT, type HostedItem, type HostedRelay, type ImportPreview, STAGE_TEXT } from "@storyteller/pod-relay";
import { Button } from "@storyteller/ui-button";
import { Modal } from "@storyteller/ui-modal";
import type { ExternalMediaTarget } from "@storyteller/ui-moodboard";
import { toast } from "@storyteller/ui-toaster";
import { useCallback, useEffect, useRef, useState } from "react";
import { type AddRow, type AddRun, type AddState, startAdding } from "./board-add";
import type { BoardStills } from "./board-stills";

export const ADD_TEXT = {
  checking: "Checking the files…",
  question: (files: number) => `Upload ${files === 1 ? "this file" : `these ${files} files`} to ArtCraft?`,
  body: "ArtCraft's servers get a copy of each file and its name. Your pod keeps the originals.",
  how: "How this works",
  howDetail:
    "The copies go to your ArtCraft library, under “Uploaded”. ArtCraft is asked to keep them private to your account, but its servers decide that. They are not copied back to your pod, and the board's pod copy does not change.",
  yes: (files: number) => (files === 1 ? "Upload" : `Upload ${files} files`),
  adding: "Uploading to ArtCraft…",
  finished: (files: number) => (files === 1 ? "The file was not added" : "Not every file was added"),
  done: (files: number) => (files === 1 ? "Added to your ArtCraft library." : `${files} files added to your ArtCraft library.`),
} as const;

const INITIAL: AddState = { phase: "checking", rows: [] };

/**
 * Adds a board's pod pictures and videos to the ArtCraft library: reads and checks them, asks once
 * with exactly what will be sent, uploads, and says what did not work. Stopping keeps it open until the upload under way has answered.
 */
export function AddPodMediaDialog({
  targets,
  openRelay,
  asset,
  added,
  onClose,
}: {
  targets: readonly ExternalMediaTarget[];
  openRelay(): Promise<HostedRelay>;
  asset: BoardStills["asset"];
  added(target: ExternalMediaTarget, item: HostedItem): void;
  onClose(): void;
}) {
  const [state, setState] = useState<AddState>(INITIAL);
  const [attempt, setAttempt] = useState(targets);
  const run = useRef<AddRun | null>(null);
  const deps = useRef({ openRelay, asset, added });
  deps.current = { openRelay, asset, added };
  const addedCount = useRef(0);

  useEffect(() => {
    let current = true;
    setState(INITIAL);
    const mine = startAdding(attempt, {
      openRelay: () => deps.current.openRelay(),
      asset: (target, signal) => deps.current.asset(target, signal),
      added: (target, item) => {
        addedCount.current++;
        deps.current.added(target, item);
      },
      onState: (next) => {
        if (current) setState(next);
      },
    });
    run.current = mine;
    return () => {
      current = false;
      mine.stop();
    };
  }, [attempt]);

  const { phase, rows } = state;
  // While a file is being uploaded, closing only stops: what became of it is shown first.
  const close = useCallback(() => {
    run.current?.stop();
    if (phase !== "adding") onClose();
  }, [onClose, phase]);

  const asking = rows.filter((row) => row.status === "asking").length;
  const failed = rows.flatMap((row, index) => (row.status === "failed" || row.status === "unavailable" ? [attempt[index]!] : []));
  const finished = phase === "finished";
  const allAdded = finished && rows.length > 0 && rows.every((row) => row.status === "added");
  useEffect(() => {
    if (!allAdded) return;
    toast.success(ADD_TEXT.done(addedCount.current));
    onClose();
  }, [allAdded, onClose]);

  const title = phase === "asking" ? ADD_TEXT.question(asking) : phase === "adding" ? ADD_TEXT.adding : finished && !allAdded ? ADD_TEXT.finished(rows.length) : ADD_TEXT.checking;
  return (
    <Modal isOpen onClose={close} accessibleTitle={title} closeOnOutsideClick={phase !== "adding"} className="w-[460px] max-w-[92vw] rounded-xl bg-ui-modal p-5 text-base-fg">
      <h2 className="pr-8 text-base font-semibold" aria-live="polite">
        {title}
      </h2>
      {phase === "asking" && <p className="mt-1.5 text-sm text-base-fg/70">{ADD_TEXT.body}</p>}
      <ul className="mt-3 max-h-64 space-y-1.5 overflow-y-auto text-sm" aria-label="Files">
        {rows.map((row, index) => (
          <li key={index} className="flex flex-col rounded-lg bg-base-fg/5 px-3 py-2">
            <span className="break-words font-medium">{nameOf(row) ?? `File ${index + 1}`}</span>
            <span className="text-xs text-base-fg/60">{describeRow(row)}</span>
          </li>
        ))}
      </ul>
      {phase === "asking" && (
        <details className="mt-3 text-xs text-base-fg/60">
          <summary className="cursor-pointer">{ADD_TEXT.how}</summary>
          <p className="mt-1">{ADD_TEXT.howDetail}</p>
        </details>
      )}
      <div className="mt-4 flex justify-end gap-2">
        {finished ? (
          <>
            {failed.length > 0 && (
              <Button variant="secondary" onClick={() => setAttempt(failed)}>
                Try again
              </Button>
            )}
            <Button onClick={close}>Close</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={close}>
              {phase === "adding" ? "Stop" : "Cancel"}
            </Button>
            {phase === "asking" && <Button onClick={() => run.current?.answer(true)}>{ADD_TEXT.yes(asking)}</Button>}
          </>
        )}
      </div>
    </Modal>
  );
}

const nameOf = (row: AddRow): string | null => (row.status === "asking" || row.status === "working" ? row.preview.name : row.status === "failed" || row.status === "added" ? row.name : null);

const KIND_WORD = { image: "Image", video: "Video", audio: "Sound" } as const satisfies Record<ImportPreview["kind"], string>;

/** "Image, image/png, 1.2 MiB": what will be sent. */
const describePreview = ({ kind, contentType, size }: ImportPreview): string =>
  `${KIND_WORD[kind]}, ${contentType}, ${size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / (1024 * 1024)).toFixed(1)} MiB`}`;

function describeRow(row: AddRow): string {
  switch (row.status) {
    case "waiting":
      return "Waiting";
    case "checking":
      return "Reading it from your pod";
    case "asking":
      return describePreview(row.preview);
    case "working":
      return STAGE_TEXT[row.stage];
    case "added":
      return row.sent ? "Added" : "Already in your ArtCraft library";
    case "failed":
      return ERROR_TEXT[row.error];
    case "unavailable":
      return row.note;
  }
}
