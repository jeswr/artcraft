import { type PodAsset, type PodLibrary, usePodDiskSaver } from "@storyteller/pod-gallery";
import { usePodMedia, usePodOriginal } from "@storyteller/pod-gallery/media";
import { usePodImport } from "@storyteller/pod-relay";
import { BoxIcon, ImageOffIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { PodImportAction } from "./PodImportAction";
import { PodSaveAction } from "./PodSaveAction";
import { assetLabel, noDrag } from "./PodTile";
import { dayHeading, describeMediaError, isRetryable, mayBeSessionEnd, SESSION_ENDED_MEDIA, VIEW_ONLY_NOTE } from "./podMessages";

/** Tab stays inside the viewer: from its last control to its first, back, and in from outside. */
function keepFocusInside(event: globalThis.KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const stops = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) => !node.hasAttribute("disabled"));
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  const inside = active !== null && root.contains(active);
  if (event.shiftKey && (!inside || active === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (!inside || active === last)) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * The actions the ArtCraft library offers that a pod item cannot have yet, each turned off with the reason.
 * Sharing and copying a link are not in this list on purpose: a pod item has no hosted page to link to, so
 * those are not offered at all, not even turned off.
 */
const DISABLED_ACTIONS = ["Use in a generation", "Add to a scene or board", "Delete"] as const;

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Shows one pod item in full, over the gallery. The file is read through the viewer loader and
 * the element is chosen from the type the loader SNIFFED in the bytes, never from what the pod
 * declares. A 3D model shows its thumbnail only: its bytes are not given to a 3D loader.
 * Everything the pod wrote about the item (name, description, prompt) is shown as text.
 *
 * It is a modal dialog: focus moves in, Tab stays inside, Escape closes only this view (it is
 * caught before the gallery's own Escape handling), and focus goes back to the tile that opened it.
 */
export function PodViewer({
  library,
  asset,
  opener,
  onClose,
  onImported,
  announce = () => undefined,
}: {
  library: PodLibrary;
  asset: PodAsset;
  opener: HTMLElement | null;
  onClose: () => void;
  /** An item was just added to the ArtCraft library (something new was uploaded). */
  onImported?: () => void;
  /** Speaks through the panel's live region. */
  announce?: (text: string) => void;
}) {
  const [detail, setDetail] = useState(asset);
  // An upload ended by closing this view is spoken through the panel's live region, which outlives it.
  const importer = usePodImport(detail, onImported, announce);
  // Offered only when the app can save files and the library has a loader for whole files.
  const saver = usePodDiskSaver();
  // Escape answers a question being asked ("no") before it closes the view.
  const importerRef = useRef(importer);
  importerRef.current = importer;
  const root = useRef<HTMLDivElement>(null);
  const rootRef = root;
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setDetail(asset);
    const abort = new AbortController();
    // The description may have been edited since the list was read.
    void library.source.get(asset.ref, abort.signal).then((result) => {
      if (result.ok && !abort.signal.aborted) setDetail(result.value);
    });
    return () => abort.abort();
  }, [library, asset]);

  useEffect(() => {
    closeRef.current?.focus();
    // Window, capture phase: before the dialog library's Escape handling, so the gallery stays open.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Tab") {
        // At the window, so it holds wherever focus is (on the body, or on the dialog library's own
        // content element behind this view), not only while it is inside the viewer.
        keepFocusInside(event, rootRef.current);
        return;
      }
      if (event.key !== "Escape" && event.key !== "Esc") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if (importerRef.current.state.status === "confirming") importerRef.current.answer(false);
      else onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus();
    };
  }, [opener]);

  const label = assetLabel(detail);
  return (
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="absolute inset-0 z-[60] flex flex-col bg-ui-background/95 text-base-fg backdrop-blur-sm sm:flex-row"
    >
      <div className="flex min-h-0 flex-1 items-center justify-center p-4">
        <PodFullMedia library={library} asset={detail} />
      </div>
      <aside className="flex w-full flex-col gap-3 overflow-y-auto border-t border-ui-panel-border bg-ui-panel p-4 sm:w-72 sm:border-l sm:border-t-0">
        <div className="flex items-start justify-between gap-2">
          <h2 className="break-words text-lg font-semibold">{label}</h2>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[3px] text-base-fg/60 hover:bg-ui-controls/60 hover:text-base-fg">
            <XIcon className="text-sm" aria-hidden="true" />
          </button>
        </div>
        <dl className="flex flex-col gap-2 text-sm">
          <Detail term="Created" value={detail.createdAt ? dayHeading(detail.createdAt) : null} />
          <Detail term="Type" value={detail.declaredType} />
          <Detail term="Description" value={detail.description} multiline />
          <Detail term="Prompt" value={detail.prompt} multiline />
        </dl>
        <p className="text-xs text-base-fg/70" id="pod-view-only-note">
          {VIEW_ONLY_NOTE}
        </p>
        {importer.available && <PodImportAction importer={importer} announce={announce} />}
        {saver && library.saveLoader && <PodSaveAction library={library} asset={detail} saver={saver} announce={announce} />}
        <div className="flex flex-col gap-2">
          {DISABLED_ACTIONS.map((action) => (
            // aria-disabled, not disabled: still reachable by keyboard, so the reason is too.
            <button key={action} type="button" aria-disabled="true" aria-describedby="pod-view-only-note" onClick={(event) => event.preventDefault()} className="cursor-not-allowed rounded-[3px] bg-ui-controls/40 px-3 py-1.5 text-left text-sm text-base-fg/70">
              {action}
            </button>
          ))}
        </div>
      </aside>
    </div>
  );
}

/** Pod text is untrusted: a text node, wrapped, with no link made out of anything in it. */
function Detail({ term, value, multiline }: { term: string; value: string | null; multiline?: boolean }) {
  if (!value) return null;
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-base-fg/60">{term}</dt>
      <dd className={multiline ? "whitespace-pre-wrap break-words" : "break-words"}>{value}</dd>
    </div>
  );
}

function PodFullMedia({ library, asset }: { library: PodLibrary; asset: PodAsset }) {
  // A model is shown by its thumbnail only; its file is never read here.
  if (asset.kind === "model3d") return <ModelPreview library={library} asset={asset} />;
  return <OriginalMedia library={library} asset={asset} />;
}

function ModelPreview({ library, asset }: { library: PodLibrary; asset: PodAsset }) {
  const media = usePodMedia(library.viewerLoader, asset.thumbnail);
  if (media.status === "ready" && media.url) {
    return <img src={media.url} alt={assetLabel(asset)} {...noDrag} className="max-h-full max-w-full object-contain" />;
  }
  if (media.status === "loading") return <div className="h-48 w-48 animate-pulse bg-white/[0.06]" data-testid="pod-viewer-loading" />;
  if (media.status === "error" || media.status === "over-budget") {
    return <Problem code={media.status === "over-budget" ? "over-budget" : media.error?.code} onRetry={media.retry} ended={mayBeSessionEnd(media.error?.code) && library.sessionEnded?.() === true} />;
  }
  return <Problem text="3D preview isn't available for pod items yet" icon="model" />;
}

function OriginalMedia({ library, asset }: { library: PodLibrary; asset: PodAsset }) {
  const original = usePodOriginal(library.viewerLoader, asset.content);
  const label = assetLabel(asset);
  if (original.status === "loading") return <div className="h-48 w-48 animate-pulse bg-white/[0.06]" data-testid="pod-viewer-loading" />;
  if (original.status === "error" || !original.url) return <Problem code={original.error?.code} onRetry={original.retry} ended={mayBeSessionEnd(original.error?.code) && library.sessionEnded?.() === true} />;
  const type = original.contentType ?? "";
  if (type.startsWith("image/")) return <img src={original.url} alt={label} {...noDrag} className="max-h-full max-w-full object-contain" />;
  if (type.startsWith("video/")) {
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption -- the pod's own file; there is no caption track to offer
      <video src={original.url} controls controlsList="nodownload noremoteplayback" disablePictureInPicture disableRemotePlayback {...noDrag} className="max-h-full max-w-full" aria-label={label} />
    );
  }
  if (type.startsWith("audio/")) {
    return <audio src={original.url} controls controlsList="nodownload noremoteplayback" {...noDrag} aria-label={label} />;
  }
  return <Problem text="This file type can't be previewed" />;
}

function Problem({ code, text, icon = "error", onRetry, ended }: { code?: Parameters<typeof describeMediaError>[0] | undefined; text?: string; icon?: "error" | "model"; onRetry?: () => void; ended?: boolean }) {
  const Icon = icon === "error" ? ImageOffIcon : BoxIcon;
  const message = ended ? SESSION_ENDED_MEDIA : (text ?? describeMediaError(code ?? "failed"));
  return (
    <div className="flex h-48 w-48 flex-col items-center justify-center gap-2 bg-black/30 px-3 text-center text-sm text-white/80" data-testid="pod-viewer-placeholder" role="status">
      <Icon className="text-2xl" aria-hidden="true" />
      <span>{message}</span>
      {onRetry && isRetryable(code) && (
        <button type="button" onClick={onRetry} className="text-xs text-blue-300 underline hover:text-blue-200">
          Try again
        </button>
      )}
    </div>
  );
}
