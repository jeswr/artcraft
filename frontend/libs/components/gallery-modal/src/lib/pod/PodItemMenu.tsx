// AUTHORED-BY Claude Opus 5.6
import type { PodAsset } from "@storyteller/pod-gallery";
import { UPLOAD_NOTE } from "@storyteller/pod-relay";
import { EyeIcon, type LucideIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { kindWord } from "./podKinds";
import type { PodAction } from "./usePodActions";

const ROW = "flex w-full items-center gap-2 whitespace-nowrap rounded-[3px] px-2 py-2 text-left text-sm hover:bg-ui-controls/60 focus-visible:bg-ui-controls/60 focus-visible:outline-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/**
 * A tile's menu, opened by its corner button or a right click: the same actions as the viewer, in the
 * look of the ArtCraft library's own menu. Drawn inside the panel (the gallery window is moved with a
 * transform, so the point is taken relative to it) and kept inside it.
 */
export function PodItemMenu({ asset, at, actions, busy, onOpen, onClose }: { asset: PodAsset; at: { x: number; y: number }; actions: readonly PodAction[]; busy: boolean; onOpen: () => void; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = menu.current;
    const frame = node?.offsetParent;
    if (!node || !frame) return;
    const outer = frame.getBoundingClientRect();
    const own = node.getBoundingClientRect();
    node.style.left = `${Math.max(8, Math.min(at.x - outer.left, outer.width - own.width - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(at.y - outer.top, outer.height - own.height - 8))}px`;
  }, [at]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    // Window, capture phase: Escape closes the menu, not the gallery.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const rows = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    rows[(rows.indexOf(document.activeElement as HTMLElement) + step + rows.length) % rows.length]?.focus();
  };
  const row = (id: string, label: string, Icon: LucideIcon, run: () => void, extra = "", off = false) => (
    <button
      key={id}
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={off ? "true" : undefined}
      className={`${ROW} ${extra || "text-base-fg"}`}
      onClick={() => {
        if (off) return;
        onClose();
        run();
      }}
    >
      <Icon className="w-4" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
  const uses = actions.filter((action) => action.group === "use");
  const rest = actions.filter((action) => action.group !== "use");
  return (
    <>
      <div
        role="presentation"
        className="absolute inset-0 z-[74]"
        onClick={onClose}
        onContextMenu={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      <div ref={menu} role="menu" aria-label="Item actions" onKeyDown={move} className="absolute z-[75] w-56 rounded-[3px] border border-ui-panel-border bg-ui-panel p-1 shadow-xl">
        {row("view", `View ${asset.kind === "model3d" ? "3D" : kindWord(asset).toLowerCase()}`, EyeIcon, onOpen)}
        {uses.length > 0 && <div className="mx-1.5 my-1 border-t border-ui-panel-border" />}
        {uses.map((action) => row(action.id, action.label, action.icon, action.run, "", busy))}
        {uses.length > 0 && <p className="px-2 pb-1 text-[11px] leading-snug text-base-fg/60">{UPLOAD_NOTE}</p>}
        {rest.length > 0 && <div className="mx-1.5 my-1 border-t border-ui-panel-border" />}
        {rest.map((action) => row(action.id, action.label, action.icon, action.run, action.group === "delete" ? "text-red-500" : "", busy))}
      </div>
    </>
  );
}
