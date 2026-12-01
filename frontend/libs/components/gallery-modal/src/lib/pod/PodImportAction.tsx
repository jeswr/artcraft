import { ADD_LABEL, ALREADY_TEXT, CANCEL_IMPORT, CONFIRM_BODY, CONFIRM_NO, CONFIRM_TITLE, CONFIRM_YES, describePreview, ERROR_TEXT, IMPORTED_LABEL, STAGE_TEXT, SUCCESS_TEXT, type PodImport } from "@storyteller/pod-relay";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef } from "react";

/** What the panel's live region says for each state of an import. Never carries pod text. */
export function importAnnouncement(state: PodImport["state"]): string {
  switch (state.status) {
    case "working":
      return STAGE_TEXT[state.stage];
    case "confirming":
      return `${CONFIRM_TITLE} ${CONFIRM_BODY}`;
    case "done":
      return SUCCESS_TEXT;
    case "error":
      return ERROR_TEXT[state.error];
    default:
      return "";
  }
}

/**
 * "Add to ArtCraft library" for the open pod item. Nothing is uploaded until the person answers the
 * confirmation, which says plainly that the file goes to ArtCraft's servers. Every state is text
 * (the already-added state is not a colour or an icon alone) and every control is a button.
 * Progress and results are spoken through the panel's one live region (`announce`).
 */
export function PodImportAction({ importer, announce }: { importer: PodImport; announce: (text: string) => void }) {
  const { state, imported, start, answer, cancel } = importer;
  const decline = useRef<HTMLButtonElement>(null);
  const announced = useRef("");

  useEffect(() => {
    const text = importAnnouncement(state);
    if (text && text !== announced.current) announce(text);
    announced.current = text;
  }, [state, announce]);

  // The safe answer has focus when the question appears, so a stray Enter does not upload anything.
  useEffect(() => {
    if (state.status === "confirming") decline.current?.focus();
  }, [state.status]);

  if (state.status === "confirming") {
    const { preview } = state;
    return (
      <div role="group" aria-labelledby="pod-import-title" aria-describedby="pod-import-body" className="flex flex-col gap-2 rounded-[3px] border border-ui-panel-border p-3 text-sm" data-testid="pod-import-confirm">
        <h3 id="pod-import-title" className="font-semibold">
          {CONFIRM_TITLE}
        </h3>
        <p id="pod-import-body" className="text-base-fg/80">
          {CONFIRM_BODY}
        </p>
        <p className="break-words text-xs text-base-fg/70" data-testid="pod-import-what">
          {preview.name ? `${preview.name}: ` : ""}
          {describePreview(preview)}
        </p>
        <div className="flex gap-2">
          <button type="button" onClick={() => answer(true)} className="rounded-[3px] bg-primary px-3 py-1.5 text-sm text-white hover:bg-primary-600">
            {CONFIRM_YES}
          </button>
          <button ref={decline} type="button" onClick={() => answer(false)} className="rounded-[3px] bg-ui-controls/60 px-3 py-1.5 text-sm hover:bg-ui-controls">
            {CONFIRM_NO}
          </button>
        </div>
      </div>
    );
  }

  if (state.status === "working") {
    return (
      <div className="flex flex-col gap-2 text-sm" data-testid="pod-import-progress">
        <span>{STAGE_TEXT[state.stage]}…</span>
        {state.stage !== "recording" && (
          <button type="button" onClick={cancel} className="self-start rounded-[3px] bg-ui-controls/60 px-3 py-1.5 text-sm hover:bg-ui-controls">
            {CANCEL_IMPORT}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      {imported ? (
        <p className="flex items-center gap-1.5 font-medium" data-testid="pod-imported">
          <CheckIcon className="text-base" aria-hidden="true" />
          {IMPORTED_LABEL}
        </p>
      ) : (
        <button type="button" onClick={start} className="self-start rounded-[3px] bg-primary px-3 py-1.5 text-left text-sm text-white hover:bg-primary-600">
          {ADD_LABEL}
        </button>
      )}
      {state.status === "done" && <p data-testid="pod-import-result">{imported ? SUCCESS_TEXT : ALREADY_TEXT}</p>}
      {state.status === "error" && (
        <>
          <p data-testid="pod-import-error">{ERROR_TEXT[state.error]}</p>
          {!imported && (
            <button type="button" onClick={start} className="self-start text-xs text-blue-300 underline hover:text-blue-200">
              Try again
            </button>
          )}
        </>
      )}
    </div>
  );
}
