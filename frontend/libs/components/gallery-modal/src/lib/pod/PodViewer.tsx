import { podAssetKey, type PodAsset, type PodLibrary } from "@storyteller/pod-gallery";
import { PodImage, type PodImageView, type PodMotionView, PodOriginal, type PodOriginalView, usePrefersReducedMotion } from "@storyteller/pod-gallery/media";
import { UPLOAD_DETAIL, UPLOAD_NOTE } from "@storyteller/pod-relay";
import { isActionReminderOpen } from "@storyteller/ui-action-reminder-modal";
import { Button } from "@storyteller/ui-button";
import { CloseButton } from "@storyteller/ui-close-button";
import { Modal } from "@storyteller/ui-modal";
import { BoxIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon, ImageOffIcon, PlayIcon, SparklesIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { PodJobLine } from "./PodJobLine";
import { assetLabel, kindWord, motionHiddenNote } from "./podKinds";
import { dayHeading, describeMediaError, isRetryable, mayBeSessionEnd, SESSION_ENDED_MEDIA } from "./podMessages";
import type { PodAction, PodActions } from "./usePodActions";

const FOCUSABLE = 'button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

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

/** The arrows belong to a player (it seeks) or a text field that has focus. */
const usesArrows = (node: Element | null) => node !== null && /^(VIDEO|AUDIO|INPUT|TEXTAREA|SELECT)$/.test(node.tagName);

/**
 * Shows one pod item in full, over the whole gallery, laid out like ArtCraft's own lightbox: the picture
 * on an opaque stage, the details beside it with the prompt first, the actions below them. The file is
 * read through the viewer loader and the element is chosen from the type the loader SNIFFED in the bytes,
 * never from what the pod declares. A 3D model shows its thumbnail only: its bytes are not given to a 3D
 * loader. Everything the pod wrote about the item (name, description, prompt) is shown as text.
 *
 * It is a modal dialog: focus moves in, Tab stays inside, Escape closes only this view (it is caught
 * before the gallery's own Escape handling), and `onClosed` puts focus back. The arrow keys move to the
 * next and previous item.
 */
export function PodViewer({
  library,
  asset,
  actions,
  onClose,
  onClosed,
  onPrevious,
  onNext,
}: {
  library: PodLibrary;
  asset: PodAsset;
  actions: PodActions;
  onClose: () => void;
  /** After it has gone: puts focus back in the grid. */
  onClosed: () => void;
  /** Absent at the ends of the list. */
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  const [detail, setDetail] = useState(asset);
  // The description of the item before this one is never shown beside the new one's picture.
  const shown = podAssetKey(detail.ref) === podAssetKey(asset.ref) ? detail : asset;
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, onClosed, onPrevious, onNext });
  latest.current = { onClose, onClosed, onPrevious, onNext };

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
    root.current?.querySelector<HTMLElement>('button[aria-label="Close"]')?.focus();
    // Window, capture phase: before the dialog library's Escape handling, so the gallery stays open.
    const onKey = (event: globalThis.KeyboardEvent) => {
      // A question is open above this view: its keys are its own.
      if (isActionReminderOpen.peek()) return;
      if (event.key === "Tab") {
        // At the window, so it holds wherever focus is (on the body, or on the dialog library's own
        // content element behind this view), not only while it is inside the viewer.
        keepFocusInside(event, root.current);
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const move = event.key === "ArrowLeft" ? latest.current.onPrevious : latest.current.onNext;
        if (!move || usesArrows(document.activeElement)) return;
        event.preventDefault();
        move();
        return;
      }
      if (event.key !== "Escape" && event.key !== "Esc") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      latest.current.onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      latest.current.onClosed();
    };
  }, []);

  const label = assetLabel(shown);
  const key = podAssetKey(shown.ref);
  const list = actions.actionsFor(shown);
  const { job } = actions;
  const busy = job?.status === "working";
  const uses = list.filter((action) => action.group === "use");
  const rest = list.filter((action) => action.group !== "use");
  const button = (action: PodAction) => (
    <Button
      key={action.id}
      variant={action.group === "delete" ? "destructive" : action.primary ? "primary" : "secondary"}
      icon={action.icon}
      // Not "disabled": that would drop the focus of the button just pressed. A second press does nothing.
      aria-disabled={busy ? "true" : undefined}
      aria-describedby={action.uploads ? "pod-upload-note" : undefined}
      onClick={action.run}
      className={`w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${action.group === "delete" ? "col-span-2 border border-red-500/20 bg-red-500/10 text-red-500 hover:bg-red-500/20" : action.id === "world" || action.id === "add" || action.id === "save" ? "col-span-2" : "px-2"}`}
    >
      {action.label}
    </Button>
  );
  return (
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      // Above the gallery's header controls (z-[70]), which it covers whole.
      className="absolute inset-0 z-[80] flex flex-col gap-4 bg-ui-panel p-4 text-base-fg sm:flex-row"
    >
      <div className="group/nav relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-black" data-testid="pod-viewer-stage">
        <PodFullMedia key={key} library={library} asset={shown} />
        {onPrevious && <NavButton side="left" label="Previous item" onClick={onPrevious} />}
        {onNext && <NavButton side="right" label="Next item" onClick={onNext} />}
      </div>
      <aside className="flex min-h-0 w-full shrink-0 flex-col sm:w-[280px]">
        <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-3">
          <h2 className="line-clamp-3 min-w-0 break-words text-base font-semibold">{label}</h2>
          <div className="flex shrink-0 items-center gap-2">
            <Modal.ExpandButton />
            <CloseButton onClick={onClose} label="Close" />
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto py-4">
          {shown.prompt && <PromptBlock key={key} prompt={shown.prompt} />}
          {shown.description && (
            <section className="space-y-2">
              <SectionTitle>Description</SectionTitle>
              <p className="whitespace-pre-wrap break-words text-sm">{shown.description}</p>
            </section>
          )}
          <section className="space-y-2">
            <SectionTitle>Information</SectionTitle>
            <dl className="border border-white/10 bg-black/20 text-sm">
              <Detail term="Created" value={shown.createdAt ? dayHeading(shown.createdAt) : null} />
              <Detail term="Kind" value={kindWord(shown)} />
              <Detail term="Type" value={shown.declaredType} />
            </dl>
          </section>
        </div>
        {(list.length > 0 || job) && (
          <div className="space-y-3 border-t border-white/10 pt-4">
            <PodJobLine job={job} onCancel={actions.cancel} />
            {uses.length > 0 && <div className="grid grid-cols-2 gap-2">{uses.map(button)}</div>}
            {uses.length > 0 && (
              <div className="text-xs text-base-fg/70" id="pod-upload-note">
                <p>{UPLOAD_NOTE}</p>
                <details className="mt-1">
                  <summary className="cursor-pointer text-base-fg/60 hover:text-base-fg">How this works</summary>
                  <p className="mt-1">{UPLOAD_DETAIL}</p>
                </details>
              </div>
            )}
            {rest.length > 0 && <div className="grid grid-cols-2 gap-2">{rest.map(button)}</div>}
          </div>
        )}
      </aside>
    </div>
  );
}

function NavButton({ side, label, onClick }: { side: "left" | "right"; label: string; onClick: () => void }) {
  const Icon = side === "left" ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={`absolute ${side === "left" ? "left-3" : "right-3"} top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center bg-black/50 text-white/70 opacity-0 transition-opacity duration-200 hover:bg-black/70 hover:text-white focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary group-hover/nav:opacity-100`}
    >
      <Icon className="text-lg" aria-hidden="true" />
    </button>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-base-fg/60">{children}</h3>;
}

/** The prompt, as text, with a copy button: it is what a person comes back to an old picture for. */
function PromptBlock({ prompt }: { prompt: string }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  };
  const Icon = copied === "yes" ? CheckIcon : CopyIcon;
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <SectionTitle>Prompt</SectionTitle>
        <button type="button" onClick={() => void copy()} aria-label="Copy prompt" className="flex items-center gap-1 text-xs text-base-fg/70 hover:text-base-fg">
          <Icon className="h-3 w-3" aria-hidden="true" />
          <span aria-live="polite">{copied === "yes" ? "Copied" : copied === "failed" ? "Couldn't copy" : "Copy"}</span>
        </button>
      </div>
      <p className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words border border-white/10 bg-black/20 px-4 py-3 text-sm leading-relaxed text-base-fg/90">{prompt}</p>
    </section>
  );
}

/** Pod text is untrusted: a text node, wrapped, with no link made out of anything in it. */
function Detail({ term, value }: { term: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="flex items-center justify-between gap-3 border-b border-white/10 px-3 py-2 last:border-0">
      <dt className="shrink-0 text-base-fg/60">{term}</dt>
      <dd className="min-w-0 break-words text-right">{value}</dd>
    </div>
  );
}

function PodFullMedia({ library, asset }: { library: PodLibrary; asset: PodAsset }) {
  const reduce = usePrefersReducedMotion();
  const [choice, setChoice] = useState<boolean>();
  const play = choice ?? !reduce;
  const systemPause = choice === undefined && reduce;
  const playback = play ? "play" : "pause";
  function withControls(view: PodMotionView, body: ReactNode) {
    return <MotionToggle view={view} play={play} setPlay={setChoice} systemPause={systemPause}>{body}</MotionToggle>;
  }

  // A model is shown by its thumbnail only; its file is never read here.
  if (asset.kind === "model3d") {
    return (
      <PodImage loader={library.viewerLoader} address={asset.thumbnail} alt={assetLabel(asset)} playback={playback} className="h-full w-full object-contain">
        {(media) => withControls(media, modelPreviewBody(library, asset, media))}
      </PodImage>
    );
  }
  return (
    <PodOriginal loader={library.viewerLoader} address={asset.content} label={assetLabel(asset)} playback={playback} className="h-full w-full object-contain">
      {(media) => withControls(media, originalBody(library, media))}
    </PodOriginal>
  );
}

function MotionToggle({ view, play, setPlay, systemPause, children }: { view: PodMotionView; play: boolean; setPlay: (next: boolean) => void; systemPause: boolean; children: ReactNode }) {
  const noteId = useId();
  if (!view.canToggleAnimation) return <>{children}</>;
  let note: string | undefined;
  if (view.motionStilled) {
    note = systemPause ? "Showing the first frame because reduced motion is on" : "Showing the first frame while playback is paused";
    if (view.motionStilled === "unchecked") note += "; it may be animated";
  }
  let hidden: string | undefined;
  if (view.motionHidden) {
    hidden = systemPause ? motionHiddenNote(view.motionHidden) : view.motionHidden === "animated" ? "Animation paused" : "Image hidden while playback is paused. It may be animated.";
  }
  return (
    <div className="flex h-full w-full flex-col items-center gap-2 pb-2">
      <div className="flex min-h-0 w-full flex-1 items-center justify-center">{hidden ? <Problem text={hidden} /> : children}</div>
      {note && (
        <p id={noteId} className="text-xs text-base-fg/70">
          {note}
        </p>
      )}
      <button
        type="button"
        aria-pressed={play}
        aria-describedby={note ? noteId : undefined}
        onClick={() => setPlay(!play)}
        className="flex items-center gap-1.5 rounded-[3px] bg-ui-controls/60 px-3 py-1.5 text-sm hover:bg-ui-controls aria-pressed:bg-ui-controls aria-pressed:font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
      >
        <PlayIcon className="text-xs" aria-hidden="true" />
        Play animation
        <span aria-hidden="true">{play ? "On" : "Off"}</span>
      </button>
    </div>
  );
}

function modelPreviewBody(library: PodLibrary, asset: PodAsset, media: PodImageView): ReactNode {
  if (media.status === "ready" && media.media) return media.media;
  if (media.status === "loading") return <div className="h-48 w-48 motion-safe:animate-pulse bg-white/[0.06]" data-testid="pod-viewer-loading" />;
  if (media.status === "error" || media.status === "over-budget") {
    return <Problem code={media.errorCode} onRetry={media.retry} ended={mayBeSessionEnd(media.errorCode) && library.sessionEnded?.() === true} />;
  }
  return <Problem text="No preview for 3D models in your pod yet" icon={asset.modelForm === "splat" ? "splat" : "model"} />;
}

function originalBody(library: PodLibrary, original: PodOriginalView): ReactNode {
  if (original.status === "loading" || original.status === "idle") return <div className="h-48 w-48 motion-safe:animate-pulse bg-white/[0.06]" data-testid="pod-viewer-loading" />;
  if (original.status !== "ready") return <Problem code={original.errorCode} onRetry={original.retry} ended={mayBeSessionEnd(original.errorCode) && library.sessionEnded?.() === true} />;
  if (original.kind === "audio") return <div className="w-full max-w-md">{original.media}</div>;
  return original.media ?? <Problem text="This file type can't be previewed" />;
}

function Problem({ code, text, icon = "error", onRetry, ended }: { code?: Parameters<typeof describeMediaError>[0] | undefined; text?: string; icon?: "error" | "model" | "splat"; onRetry?: () => void; ended?: boolean }) {
  const Icon = icon === "error" ? ImageOffIcon : icon === "splat" ? SparklesIcon : BoxIcon;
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
