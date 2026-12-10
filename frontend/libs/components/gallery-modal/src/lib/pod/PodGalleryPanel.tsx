import { Button } from "@storyteller/ui-button";
import { LoadingSpinner } from "@storyteller/ui-loading-spinner";
import { SliderV2 } from "@storyteller/ui-sliderv2";
import { Tooltip } from "@storyteller/ui-tooltip";
import { podAssetKey, usePodAssets, usePodGalleryBlocked, type PodAsset, type PodFolder, type PodGalleryAccess, type PodLibrary } from "@storyteller/pod-gallery";
import { ChevronRightIcon, FolderIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PodPanelFrame, PodSkeleton } from "./PodPanelFrame";
import { PodTile } from "./PodTile";
import { PodViewer } from "./PodViewer";
import { prepareOutsideRegion, speakOutside } from "./podAnnounce";
import { GRID_PADDING, groupByDay, layoutGrid, visibleRows } from "./podLayout";
import { describeListError, EMPTY_DETAIL, EMPTY_FOLDER_TITLE, EMPTY_TITLE, LIBRARY_ROOT_LABEL, LISTING_LOOP_TITLE, REFRESH_LIST_DETAIL, VIEW_ONLY_NOTE } from "./podMessages";

export interface PodGalleryPanelProps {
  access: PodGalleryAccess;
  /** The source switch, drawn by the gallery so it sits where it does in the ArtCraft view. */
  sourceSwitch: ReactNode;
  onClose: () => void;
  /** The gallery's column slider, shared so the size survives switching source. */
  sliderValue: number;
  onSliderChange: (value: number) => void;
  minColumns: number;
  maxColumns: number;
  gridColumns: number;
  imageFit: "cover" | "contain";
  /** Something was added to the ArtCraft library from here: the hosted view refreshes when it is shown again. */
  onImported?: () => void;
}

/** How close to the end of the list (in pixels) the next page is asked for. */
const LOAD_MORE_DISTANCE = 100;
/** Sizes assumed before the view has been measured (and where nothing can be measured). */
const FALLBACK_WIDTH = 1000;
const FALLBACK_HEIGHT = 600;
const DUPLICATE_PAGE_TITLE = "Stopped loading because the last page added no new items";

/**
 * The "My pod" source of the gallery: the assets in the person's pod library, newest day first,
 * shown in pages and drawn by row (only the rows near the view are mounted, and never more tiles
 * than the tile loader has room for). View only. Mounted only while the gallery is open on this
 * source and a pod is connected; unmounting releases every picture it holds.
 *
 * The library's year and month folders are shown above the grid; opening one shows that folder
 * alone (a year's months, a month's items) with a path back to the library. Moving between
 * folders unmounts the old folder's tiles, so their pictures are released, and moves focus to
 * the new folder's first entry (or its empty or error state) and says where the person now is.
 */
export default function PodGalleryPanel({ access, sourceSwitch, onClose, sliderValue, onSliderChange, minColumns, maxColumns, gridColumns, imageFit, onImported }: PodGalleryPanelProps) {
  // The folders opened from the library down to the one shown; empty for the library itself.
  const [path, setPath] = useState<readonly PodFolder[]>([]);
  const folder = path.length > 0 ? path[path.length - 1]! : null;
  // Another account's folders mean nothing in this one: start again from its library.
  const [pathAccess, setPathAccess] = useState(access);
  if (pathAccess !== access) {
    setPathAccess(access);
    setPath([]);
  }
  const { state, loadMore, refresh } = usePodAssets(access, folder);
  // A read was refused for an address this window may not contact yet: said here, allowed in Settings.
  const blocked = usePodGalleryBlocked();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ scrollTop: 0, width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT });
  const [open, setOpen] = useState<{ asset: PodAsset; opener: HTMLElement } | null>(null);

  const measure = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const width = node.clientWidth || FALLBACK_WIDTH;
    const height = node.clientHeight || FALLBACK_HEIGHT;
    setView((current) => (current.width === width && current.height === height && current.scrollTop === node.scrollTop ? current : { scrollTop: node.scrollTop, width, height }));
  }, []);
  const setScrollNode = useCallback(
    (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) measure();
    },
    [measure],
  );
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measure]);

  // Focus can follow the folder opener or its temporary spinner until the person moves elsewhere.
  const focusPending = useRef<Element | null>(null);
  const go = useCallback((next: readonly PodFolder[]) => {
    focusPending.current = document.activeElement;
    const node = scrollRef.current;
    if (node) node.scrollTop = 0;
    setView((current) => (current.scrollTop === 0 ? current : { ...current, scrollTop: 0 }));
    setPath(next);
  }, []);
  useEffect(() => {
    if (!focusPending.current || state.status === "loading") return;
    const node = scrollRef.current;
    const active = document.activeElement;
    if (active !== document.body && (active !== focusPending.current || !node?.contains(active))) {
      focusPending.current = null;
      return;
    }
    const target = node?.querySelector<HTMLElement>("[data-pod-folder], [data-pod-tile] > button, [data-pod-focus-target]");
    if (!target) return; // nothing to focus yet: keep waiting rather than leave focus on the page
    target.focus();
    // The spinner of a first page with nothing showable holds focus only until the next page arrives.
    focusPending.current = target.hasAttribute("data-pod-focus-provisional") ? target : null;
  }, [state]);

  const ready = state.status === "ready" ? state : null;
  const groups = useMemo(() => (ready ? groupByDay(ready.items) : []), [ready?.items]);
  const layout = useMemo(() => layoutGrid(groups, gridColumns, view.width), [groups, gridColumns, view.width]);
  const rows = useMemo(() => visibleRows(layout, view.scrollTop, view.height), [layout, view.scrollTop, view.height]);

  // A list that does not fill the view has no scrolling to ask for the next page.
  useEffect(() => {
    if (ready?.hasMore && !ready.loadingMore && !ready.loadMoreFailed && (ready.items.length === 0 || layout.total - view.height < LOAD_MORE_DISTANCE)) loadMore();
  }, [ready, layout.total, view.height, loadMore]);

  // What an import says (progress, the question, the result), spoken through the one live region below.
  const [importNotice, setImportNotice] = useState("");
  const closeViewer = useCallback(() => {
    setOpen(null);
    setImportNotice("");
  }, []);
  // The outcome of an upload ended by closing the viewer is spoken here; one ended by closing the whole
  // gallery arrives after this panel (and its region) is gone, so it goes to a region on the page.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    prepareOutsideRegion();
    return () => {
      mounted.current = false;
    };
  }, []);
  const announceImport = useCallback((text: string) => (mounted.current ? setImportNotice(text) : speakOutside(text)), []);
  // A reload starts a new list: the item that was open belongs to the old one.
  useEffect(() => {
    if (state.status !== "ready") setOpen(null);
  }, [state.status]);
  // Closing the gallery frees every picture: the library outlives this panel, so releasing the holds
  // would leave the pictures cached as live blob URLs. Purging revokes them; resuming lets the next
  // open load again.
  const libraryRef = useRef<PodLibrary | null>(null);
  libraryRef.current = state.status === "ready" ? state.library : null;
  useEffect(
    () => () => {
      const library = libraryRef.current;
      if (!library) return;
      for (const loader of [library.tileLoader, library.viewerLoader]) {
        loader.purge();
        loader.resume();
      }
    },
    [],
  );
  const emptyTitle = ready?.unreadable ? "No viewable items" : folder ? EMPTY_FOLDER_TITLE : EMPTY_TITLE;
  const stopped = ready?.pagingStopped ? `${ready.pagingStopped === "listing-loop" ? LISTING_LOOP_TITLE : DUPLICATE_PAGE_TITLE}. ${REFRESH_LIST_DETAIL}` : null;
  const listed = stopped ?? (ready ? describeListed(ready.folders.length, ready.items.length, ready.hasMore, emptyTitle, folder !== null) : "");
  // Inside a folder every announcement says which one, so a move between folders is heard.
  const where = folder ? `${path.map((one) => one.name).join(", ")}: ` : "";
  // The refusal is spoken through this one region, which exists from the start: a status line that
  // mounts already filled is often not announced.
  const announcement = importNotice
    ? importNotice
    : state.status === "loading"
      ? folder
        ? `Opening ${folder.name}`
        : "Loading your pod library"
      : state.status === "error"
        ? where + (blocked ?? describeListError(state.error).title)
        : blocked && listed
          ? `${where}${listed}${stopped ? "" : "."} ${blocked}`
          : where + listed;

  const controls = (
    <>
      <Tooltip position="top" content="Refresh list" closeOnClick={true}>
        <Button variant="action" onClick={refresh} className="relative z-[51] h-9 w-9 p-2.5" disabled={state.status === "loading"} aria-label="Refresh list">
          <RefreshCwIcon className={`text-lg text-base-fg ${state.status === "loading" ? "animate-spin" : ""}`} />
        </Button>
      </Tooltip>
      <div className="relative z-[51] mx-3 hidden w-32 items-center gap-2 sm:flex">
        <SliderV2
          min={minColumns}
          max={maxColumns}
          value={sliderValue}
          onChange={onSliderChange}
          step={1}
          variant="classic"
          showTooltip={false}
          className="w-full"
          showProgressBar={false}
          tooltipContent={`${maxColumns - (sliderValue - minColumns)} columns`}
        />
      </div>
    </>
  );

  return (
    <PodPanelFrame sourceSwitch={sourceSwitch} controls={controls} onClose={onClose}>
      <div
        ref={setScrollNode}
        className="flex-1 overflow-y-auto bg-ui-panel"
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          setView((current) => (current.scrollTop === scrollTop ? current : { ...current, scrollTop }));
          if (scrollHeight - scrollTop - clientHeight < LOAD_MORE_DISTANCE) loadMore();
        }}
      >
        <span role="status" aria-live="polite" className="sr-only" data-testid="pod-announcement">
          {announcement}
        </span>
        <p className="px-4 pt-3 text-xs text-base-fg/70" data-testid="pod-view-only">
          {VIEW_ONLY_NOTE}
        </p>
        {blocked && state.status !== "error" && (
          <p className="px-4 pt-2 text-xs text-amber-300" data-testid="pod-blocked">
            {blocked}
          </p>
        )}
        {path.length > 0 && <FolderPath path={path} onGo={go} />}
        {ready && ready.folders.length > 0 && (
          <ul aria-label="Folders" className="flex flex-wrap gap-2 px-4 pt-3" data-testid="pod-folders">
            {ready.folders.map((entry) => (
              <li key={`${entry.kind}-${entry.name}-${ready.folders.indexOf(entry)}`}>
                <button
                  type="button"
                  data-pod-folder
                  onClick={() => go([...path, entry])}
                  className="flex items-center gap-2 rounded-[3px] bg-ui-controls px-3 py-1.5 text-sm text-base-fg hover:bg-ui-controls/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                  aria-label={`${entry.name}, folder`}
                >
                  <FolderIcon className="text-sm" aria-hidden="true" />
                  {entry.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        {state.status === "loading" && <PodSkeleton columns={gridColumns} />}
        {state.status === "error" && <ListError kind={state.error} blocked={blocked} onRetry={refresh} />}
        {ready && ready.items.length === 0 && ready.hasMore && !ready.loadMoreFailed && (
          <div className="flex justify-center py-12 outline-none" tabIndex={-1} data-pod-focus-target data-pod-focus-provisional>
            <LoadingSpinner className="h-8 w-8" />
            <span className="sr-only">Loading more items</span>
          </div>
        )}
        {ready && ready.items.length === 0 && !ready.hasMore && !ready.pagingStopped && ready.folders.length === 0 && (
          <div className="flex h-64 items-center justify-center px-6">
            <div className="flex max-w-sm flex-col items-center gap-2 text-center outline-none" tabIndex={-1} data-pod-focus-target>
              <div className="text-sm text-base-fg/70">{emptyTitle}</div>
              {!folder && <div className="text-xs text-base-fg/60">{EMPTY_DETAIL}</div>}
              {ready.unreadable > 0 && <UnreadableNote count={ready.unreadable} />}
            </div>
          </div>
        )}
        {ready && ready.items.length > 0 && (
          <div className="relative" style={{ height: layout.total }} data-testid="pod-grid">
            {rows.map((row) =>
              row.kind === "heading" ? (
                <h3 key={row.key} className="text-md absolute font-medium text-base-fg/70" style={{ top: row.top, left: GRID_PADDING, height: row.height }}>
                  {row.label}
                </h3>
              ) : (
                row.assets.map((asset, column) => (
                  <PodTile
                    key={podAssetKey(asset.ref)}
                    loader={ready.library.tileLoader}
                    sessionEnded={ready.library.sessionEnded?.bind(ready.library)}
                    asset={asset}
                    imageFit={imageFit}
                    onOpen={(item, opener) => setOpen({ asset: item, opener })}
                    style={{ top: row.top, left: GRID_PADDING + column * (layout.tileSize + layout.gap), width: layout.tileSize, height: layout.tileSize }}
                  />
                ))
              ),
            )}
          </div>
        )}
        {ready && (ready.items.length > 0 || ready.loadMoreFailed || ready.pagingStopped) && (
          <div className="px-4 pb-4">
            {ready.loadingMore && (
              <div className="flex justify-center py-4">
                <LoadingSpinner className="h-8 w-8" />
              </div>
            )}
            {ready.loadMoreFailed && (
              <div className="flex items-center justify-center gap-3 py-4 text-xs text-base-fg/70" role="alert" tabIndex={-1} data-pod-focus-target>
                <span>{ready.loadMoreError === "sign-in" ? "Sign in to your pod again (Settings, under Solid pod), then retry." : ready.loadMoreError === "forbidden" ? "Your pod refused access." : "Couldn't load more."}</span>
                <button
                  type="button"
                  className="text-blue-400 underline hover:text-blue-300"
                  onClick={(event) => {
                    if (ready.items.length === 0) focusPending.current = event.currentTarget;
                    loadMore({ force: true });
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            {stopped ? (
              <div className="flex justify-center py-4 text-xs text-base-fg/70" tabIndex={-1} data-pod-focus-target>{stopped}</div>
            ) : !ready.hasMore && <div className="flex justify-center py-4 text-xs text-base-fg/60">No more items</div>}
            {ready.unreadable > 0 && (
              <div className="flex justify-center">
                <UnreadableNote count={ready.unreadable} />
              </div>
            )}
          </div>
        )}
      </div>

      {ready && open && <PodViewer library={ready.library} asset={open.asset} opener={open.opener} onClose={closeViewer} onImported={onImported} announce={announceImport} />}
    </PodPanelFrame>
  );
}

/** A failed listing. While a read was refused for an address, that is the reason given, not a generic one. */
function ListError({ kind, blocked, onRetry }: { kind: Parameters<typeof describeListError>[0]; blocked: string | null; onRetry: () => void }) {
  const { title, detail } = describeListError(kind);
  return (
    <div className="flex h-64 items-center justify-center px-6" role="alert">
      <div className="flex max-w-xs flex-col items-center gap-3 text-center text-sm outline-none" tabIndex={-1} data-pod-focus-target>
        {blocked ? (
          <div className="text-base-fg/70" data-testid="pod-blocked">
            {blocked}
          </div>
        ) : (
          <>
            <div className="text-base-fg/70">{title}</div>
            <div className="text-xs text-base-fg/60">{detail}</div>
          </>
        )}
        {kind !== "listing-loop" && (
          <button type="button" className="text-xs text-blue-400 underline hover:text-blue-300" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}

/** What the live region says about a loaded list: folders and items, or that it is empty. */
function describeListed(folders: number, items: number, hasMore: boolean, emptyTitle: string, inFolder: boolean): string {
  if (folders === 0 && items === 0) return hasMore ? "0 items loaded" : emptyTitle;
  const parts: string[] = [];
  if (folders > 0) parts.push(`${folders} ${folders === 1 ? "folder" : "folders"}`);
  // A year folder holds only folders; the library and a month always say how many items loaded.
  if (items > 0 || !inFolder || hasMore) parts.push(`${items} ${items === 1 ? "item" : "items"} loaded${hasMore ? ", more available" : ""}`);
  return parts.join(", ");
}

/** The way back: the library, then each folder opened; the last one is where the person is. */
function FolderPath({ path, onGo }: { path: readonly PodFolder[]; onGo: (path: readonly PodFolder[]) => void }) {
  const crumb = "rounded-[3px] px-1 text-blue-400 underline hover:text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
  return (
    <nav aria-label="Folder path" className="px-4 pt-3 text-sm" data-testid="pod-folder-path">
      <ol className="flex flex-wrap items-center gap-1">
        <li>
          <button type="button" className={crumb} onClick={() => onGo([])}>
            {LIBRARY_ROOT_LABEL}
          </button>
        </li>
        {path.map((entry, index) => (
          <li key={index} className="flex items-center gap-1">
            <ChevronRightIcon className="text-xs text-base-fg/60" aria-hidden="true" />
            {index === path.length - 1 ? (
              <span aria-current="page" className="px-1 text-base-fg">
                {entry.name}
              </span>
            ) : (
              <button type="button" className={crumb} onClick={() => onGo(path.slice(0, index + 1))}>
                {entry.name}
              </button>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function UnreadableNote({ count }: { count: number }) {
  return (
    <div className="text-xs text-base-fg/60">
      {count === 1 ? "1 file in your pod library can't be shown here." : `${count} files in your pod library can't be shown here.`}
    </div>
  );
}
