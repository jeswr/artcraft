import { usePodMirrorView } from "@storyteller/pod-mirror-ui";
import { Button } from "@storyteller/ui-button";
import { LoadingSpinner } from "@storyteller/ui-loading-spinner";
import { SliderV2 } from "@storyteller/ui-sliderv2";
import { Tooltip } from "@storyteller/ui-tooltip";
import { podAssetKey, usePodAssets, usePodGalleryBlocked, type PodAsset, type PodAssetKind, type PodFolder, type PodGalleryAccess, type PodLibrary } from "@storyteller/pod-gallery";
import { openPodSettings, openPodSettingsToCopyLibrary } from "@storyteller/pod-session";
import { ArrowUpIcon, ChevronRightIcon, FolderIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { PodEmptyDetail } from "./PodEmpty";
import { PodItemMenu } from "./PodItemMenu";
import { PodJobLine } from "./PodJobLine";
import { PodPanelFrame, PodSkeleton, PodStateButton } from "./PodPanelFrame";
import { type PodPicker, PodPickerFooter, usePodSelection } from "./PodPicker";
import { PodSelectionBar, useTicked } from "./PodSelection";
import { PodTile } from "./PodTile";
import { PodViewer } from "./PodViewer";
import { prepareOutsideRegion, speakOutside } from "./podAnnounce";
import { describeFiltered, filterAssets, KIND_LABELS, type KindFilter } from "./podFilter";
import { GRID_PADDING, groupByDay, layoutGrid, visibleRows } from "./podLayout";
import { countOf, describeListError, EMPTY_FOLDER_TITLE, EMPTY_TITLE, isForSettings, LIBRARY_ROOT_LABEL, LISTING_LOOP_TITLE, NEW_ITEMS_TEXT, REFRESH_LIST_DETAIL, SETTINGS_LABEL, SIGNED_OUT_TITLE } from "./podMessages";
import { type PodHostedHandlers, usePodActions } from "./usePodActions";
import { useOnline } from "./useOnline";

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
  /** What the ArtCraft library's items can be sent to; the same is offered here, after an upload. */
  handlers?: PodHostedHandlers;
  /** Set when the gallery is a picker: tiles are picked instead of opened. */
  picker?: PodPicker;
}

const NO_HANDLERS: PodHostedHandlers = {};
const ALL_KINDS: readonly PodAssetKind[] = ["image", "video", "model3d", "audio"];
/** Two galleries can show one library (a picker over the open gallery): the last to close frees the pictures. */
const showing = new WeakMap<PodLibrary, number>();

/** How close to the end of the list (in pixels) the next page is asked for. */
const LOAD_MORE_DISTANCE = 100;
/** Items a search goes through without a new match before it asks whether to go on. */
const SEARCH_STRETCH = 500;
/** So many just-saved items are read one by one into an open list; more are left to a fresh listing. */
const ADD_AT_ONCE = 12;
/** Items saved together are added together. */
const GATHER_MS = 700;
/** Sizes assumed before the view has been measured (and where nothing can be measured). */
const FALLBACK_WIDTH = 1000;
const FALLBACK_HEIGHT = 600;
const DUPLICATE_PAGE_TITLE = "Stopped loading because the last page added no new items";

/**
 * The "My pod" source of the gallery: the assets in the person's pod library, newest day first,
 * shown in pages and drawn by row (only the rows near the view are mounted, and never more tiles
 * than the tile loader has room for). Mounted only while the gallery is open on this source and a pod
 * is connected; unmounting releases every picture it holds.
 *
 * In the gallery itself a tile opens the viewer and its menu holds the item's actions. In a picker a tile
 * is picked, and the bar at the bottom uploads what was picked and hands over the hosted items.
 *
 * The library's year and month folders are shown above the grid; opening one shows that folder
 * alone (a year's months, a month's items) with a path back to the library. Moving between
 * folders unmounts the old folder's tiles, so their pictures are released, and moves focus to
 * the new folder's first entry (or its empty or error state) and says where the person now is.
 */
export default function PodGalleryPanel({ access, sourceSwitch, onClose, sliderValue, onSliderChange, minColumns, maxColumns, gridColumns, imageFit, onImported, handlers = NO_HANDLERS, picker }: PodGalleryPanelProps) {
  // The folders opened from the library down to the one shown; empty for the library itself.
  const [path, setPath] = useState<readonly PodFolder[]>([]);
  const folder = path.length > 0 ? path[path.length - 1]! : null;
  // Another account's folders mean nothing in this one: start again from its library.
  const [pathAccess, setPathAccess] = useState(access);
  if (pathAccess !== access) {
    setPathAccess(access);
    setPath([]);
  }
  const { state, loadMore, refresh, lacks, add, remove } = usePodAssets(access, folder);
  // A read was refused for an address this window may not contact yet: said here, allowed in Settings.
  const blocked = usePodGalleryBlocked();
  const online = useOnline();
  // Settings opens in place of the gallery, never over it.
  const toSettings = useCallback(() => {
    onClose();
    openPodSettings();
  }, [onClose]);
  const toCopyLibrary = useCallback(() => {
    onClose();
    openPodSettingsToCopyLibrary();
  }, [onClose]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ scrollTop: 0, width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT });
  const [open, setOpen] = useState<PodAsset | null>(null);
  const [menu, setMenu] = useState<{ asset: PodAsset; at: { x: number; y: number }; opener: HTMLElement } | null>(null);
  const [kind, setKind] = useState<KindFilter>("all");
  const [text, setText] = useState("");
  const selection = usePodSelection(picker);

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
  // The button goes with the failure it stands under; focus follows to what comes in its place.
  const retry = () => {
    focusPending.current = document.activeElement;
    refresh();
  };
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

  // What the copier saves while the list is open. At the top it goes in by itself; for someone further
  // down nothing moves, and a button brings it.
  const { onSaved } = usePodMirrorView() ?? {};
  const [arrived, setArrived] = useState<readonly string[]>([]);
  useEffect(() => onSaved?.((url) => setArrived((current) => [...current, url])), [onSaved]);
  // A list that starts again reads everything afresh.
  useEffect(() => {
    if (state.status === "loading") setArrived([]);
  }, [state.status]);
  const missing = useMemo(() => (ready ? arrived.filter(lacks) : []), [ready, arrived, lacks]);
  const [unread, setUnread] = useState(false);
  const atTop = view.scrollTop < GRID_PADDING;
  useEffect(() => {
    if (missing.length === 0 || missing.length > ADD_AT_ONCE || !atTop || unread) return;
    const timer = setTimeout(() => void add(missing).then((all) => (all ? setArrived((current) => current.filter((url) => !missing.includes(url))) : setUnread(true))), GATHER_MS);
    return () => clearTimeout(timer);
  }, [missing, atTop, unread, add]);
  useEffect(() => {
    if (missing.length === 0) setUnread(false);
  }, [missing]);
  const newWaiting = missing.length > 0 && (!atTop || unread || missing.length > ADD_AT_ONCE);
  const showNew = () => {
    focusPending.current = document.activeElement;
    const node = scrollRef.current;
    if (node) node.scrollTop = 0;
    // At the top the few are added by themselves; otherwise the list is read again.
    if (unread || missing.length > ADD_AT_ONCE) refresh();
    else measure();
  };
  const kinds = picker?.kinds ?? null;
  const items = useMemo(() => (ready ? filterAssets(ready.items, kinds, kind, text) : []), [ready?.items, kinds, kind, text]);
  const filtering = kind !== "all" || text.trim() !== "";
  const groups = useMemo(() => groupByDay(items), [items]);
  // The order on screen, which the viewer's next and previous follow.
  const ordered = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  const { keys: tickedKeys, ticked, toggle: tick, untick, clear: untickAll } = useTicked(ordered);
  // Another folder or a list read afresh starts with nothing ticked.
  useEffect(() => untickAll(), [path, state.status, untickAll]);
  const layout = useMemo(() => layoutGrid(groups, gridColumns, view.width), [groups, gridColumns, view.width]);
  const rows = useMemo(() => visibleRows(layout, view.scrollTop, view.height), [layout, view.scrollTop, view.height]);

  // Every page read is one request per item, so a search that finds nothing for a long stretch waits
  // for the person instead of reading the whole library.
  const checked = ready?.items.length ?? 0;
  const search = useRef({ key: "", found: 0, from: 0 });
  const searchKey = JSON.stringify([kind, text.trim(), path.map((one) => one.name)]);
  if (search.current.key !== searchKey || search.current.found !== items.length || checked < search.current.from) search.current = { key: searchKey, found: items.length, from: checked };
  const statusRef = useRef<HTMLSpanElement | null>(null);
  const [, keepSearching] = useReducer((count: number) => count + 1, 0);
  const searchHeld = Boolean(ready?.hasMore) && !ready?.loadingMore && !ready?.loadMoreFailed && (filtering || kinds !== null) && checked - search.current.from >= SEARCH_STRETCH;

  // A list that does not fill the view has no scrolling to ask for the next page.
  useEffect(() => {
    if (searchHeld) return;
    if (ready?.hasMore && !ready.loadingMore && !ready.loadMoreFailed && (items.length === 0 || layout.total - view.height < LOAD_MORE_DISTANCE)) loadMore();
  }, [ready, items.length, layout.total, view.height, loadMore, searchHeld]);

  // What an action says (progress, the result), spoken through the one live region below.
  const [importNotice, setImportNotice] = useState("");
  // Old news once the person looks elsewhere: from then on the list speaks for itself again. (Before
  // `usePodActions` below, so a result that arrives in the same update is kept.)
  useEffect(() => setImportNotice(""), [path, kind, text]);
  useEffect(() => {
    if (state.status === "loading") setImportNotice("");
  }, [state.status]);
  // An outcome that arrives after the gallery closed finds this panel's region gone: it goes to one on the page.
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
    if (state.status === "ready") return;
    setOpen(null);
    setMenu(null);
  }, [state.status]);

  const focusTile = useCallback((asset: PodAsset | null) => {
    const root = scrollRef.current;
    const key = asset ? podAssetKey(asset.ref) : null;
    const tiles = Array.from(root?.querySelectorAll<HTMLElement>("[data-pod-tile]") ?? []);
    const tile = tiles.find((node) => node.dataset["podTile"] === key) ?? tiles[0];
    (tile?.querySelector<HTMLElement>("button") ?? root?.querySelector<HTMLElement>("[data-pod-focus-target], [data-pod-search]"))?.focus();
  }, []);
  const lastOpen = useRef<PodAsset | null>(null);
  if (open) lastOpen.current = open;
  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;
  // After a deletion, or a save that removes the selection bar, return lost focus to a tile.
  const refocus = useRef<{ to: PodAsset | null } | null>(null);
  useEffect(() => {
    if (!refocus.current) return;
    const { to } = refocus.current;
    refocus.current = null;
    if (open || (document.activeElement && document.activeElement !== document.body)) return;
    // A resize or scroll during the save may have unmounted the picture. Bring its row back
    // before looking for the button, or focus would jump to an unrelated picture.
    const root = scrollRef.current;
    if (to && root) {
      const key = podAssetKey(to.ref);
      const row = layout.rows.find((entry) => entry.kind === "tiles" && entry.assets.some((asset) => podAssetKey(asset.ref) === key));
      if (row && !rows.includes(row)) {
        root.scrollTop = row.top;
        if (root.scrollTop !== view.scrollTop) {
          refocus.current = { to };
          measure();
          return;
        }
      }
    }
    focusTile(to);
  }, [open, ticked, layout, rows, view.scrollTop, measure, focusTile]);
  const deleted = useCallback(
    (asset: PodAsset) => {
      const key = podAssetKey(asset.ref);
      const list = orderedRef.current;
      const index = list.findIndex((one) => podAssetKey(one.ref) === key);
      const neighbour = list[index + 1] ?? list[index - 1] ?? null;
      setOpen((current) => (current && podAssetKey(current.ref) === key ? neighbour : current));
      if (lastOpen.current && podAssetKey(lastOpen.current.ref) === key) lastOpen.current = neighbour;
      refocus.current = { to: neighbour };
      untick(asset);
      remove(asset);
    },
    [remove, untick],
  );
  const saved = (asset: PodAsset) => {
    if (document.activeElement?.closest('[role="group"][aria-label="Selected items"]')) refocus.current = { to: asset };
    untick(asset);
  };
  const actions = usePodActions({ library: ready?.library ?? null, handlers, onImported, onDeleted: deleted, onSaved: saved, ticked, announce: announceImport });
  // Closing the gallery frees every picture: the library outlives this panel, so releasing the holds
  // would leave the pictures cached as live blob URLs. Purging revokes them; resuming lets the next
  // open load again.
  const shownLibrary = ready?.library ?? null;
  const libraryRef = useRef<PodLibrary | null>(null);
  useEffect(() => {
    if (!shownLibrary || libraryRef.current === shownLibrary) return;
    if (libraryRef.current) stopShowing(libraryRef.current);
    libraryRef.current = shownLibrary;
    showing.set(shownLibrary, (showing.get(shownLibrary) ?? 0) + 1);
  }, [shownLibrary]);
  useEffect(
    () => () => {
      if (libraryRef.current) stopShowing(libraryRef.current);
      libraryRef.current = null;
    },
    [],
  );
  // What came of the last action is about another item than the one now opened.
  const { dismiss } = actions;
  const show = useCallback(
    (asset: PodAsset) => {
      dismiss();
      setOpen(asset);
    },
    [dismiss],
  );
  const ticking = ticked.length > 0;
  const canTick = !picker && Boolean(actions.saveMany || actions.deleteMany);
  const onTick = useCallback(
    (asset: PodAsset, through: boolean) => {
      dismiss();
      tick(asset, through);
    },
    [dismiss, tick],
  );
  const letGo = () => {
    // The bar goes, and with it the button that had focus.
    if (document.activeElement?.closest('[role="group"][aria-label="Selected items"]')) focusTile(ticked[0] ?? null);
    untickAll();
  };
  const openIndex = open ? ordered.findIndex((one) => podAssetKey(one.ref) === podAssetKey(open.ref)) : -1;
  const step = (index: number) => {
    const next = ordered[index];
    if (!next) return undefined;
    return () => {
      show(next);
      if (index >= ordered.length - 3) loadMore();
    };
  };
  const emptyTitle = ready && ready.items.length > 0 ? (filtering ? "Nothing matches" : "Nothing here can be used for this") : ready?.unreadable ? "No viewable items" : folder ? EMPTY_FOLDER_TITLE : EMPTY_TITLE;
  const stopped = ready?.pagingStopped ? `${ready.pagingStopped === "listing-loop" ? LISTING_LOOP_TITLE : DUPLICATE_PAGE_TITLE}. ${REFRESH_LIST_DETAIL}` : null;
  const listed = stopped ?? (ready ? (filtering ? describeFiltered({ matches: items.length, checked: ready.items.length, hasMore: ready.hasMore, loading: ready.loadingMore }) : describeListed(picker ? 0 : ready.folders.length, items.length, ready.hasMore, emptyTitle, folder !== null)) : "");
  const picked = ticking ? `${countOf(ticked.length, "item")} selected` : "";
  // Inside a folder every announcement says which one, so a move between folders is heard.
  const where = folder ? `${path.map((one) => one.name).join(", ")}: ` : "";
  // The refusal is spoken through this one region, which exists from the start: a status line that
  // mounts already filled is often not announced.
  const announcement = importNotice
    ? importNotice
    : picked
      ? picked
      : state.status === "loading"
      ? folder
        ? `Opening ${folder.name}`
        : "Loading your pod library"
      : state.status === "error"
        ? where + (blocked ?? describeListError(state.error, online).title)
        : blocked && listed
          ? `${where}${listed}${stopped ? "" : "."} ${blocked}`
          : where + listed + (newWaiting ? `${listed && !stopped ? "." : ""} ${NEW_ITEMS_TEXT}` : "");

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

  // A year folder holds only months: there is nothing in it to look through.
  const searchable = folder?.kind !== "year" && state.status !== "error";
  const offered = picker?.kinds ?? ALL_KINDS;
  return (
    <PodPanelFrame sourceSwitch={sourceSwitch} controls={controls} onClose={onClose} batchResult={!picker && !open && ticking && !!actions.job}>
      {searchable && (
        <div className="col-span-full flex flex-wrap items-center gap-2 border-b border-ui-panel-border bg-ui-panel px-4 py-2 [@media(max-height:420px)]:py-1" role="search" aria-label="My pod">
          {offered.length > 1 && (
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Show">
              {(["all", ...offered] as const).map((one) => (
                <button
                  key={one}
                  type="button"
                  aria-pressed={kind === one}
                  onClick={() => setKind(one)}
                  className={`rounded-[3px] px-2 py-1 text-sm font-medium transition-colors sm:px-3 ${kind === one ? "bg-ui-controls text-base-fg" : "text-base-fg/60 hover:text-base-fg"}`}
                >
                  {KIND_LABELS[one]}
                </button>
              ))}
            </div>
          )}
          <label className="relative ml-auto w-full sm:w-64 [@media(max-height:420px)]:w-56">
            <span className="sr-only">Search names and prompts</span>
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-base-fg/50" aria-hidden="true" />
            <input
              type="search"
              data-pod-search
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Search names and prompts"
              className="h-9 w-full rounded-[3px] border border-ui-controls-border bg-ui-controls/60 pl-8 pr-2 text-sm text-base-fg outline-none placeholder:text-base-fg/40 focus:border-primary"
            />
          </label>
          {filtering && ready && (
            <span ref={statusRef} tabIndex={-1} className="w-full text-xs text-base-fg/60 outline-none" data-testid="pod-filter-status">
              {listed}
            </span>
          )}
        </div>
      )}
      <div
        ref={setScrollNode}
        className="row-start-3 flex-1 overflow-y-auto bg-ui-panel [@media(max-height:420px)]:min-h-16"
        // Focus can scroll a tile into view before the scroll event. Mount the next row for Tab.
        onFocus={measure}
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          setView((current) => (current.scrollTop === scrollTop ? current : { ...current, scrollTop }));
          if (scrollHeight - scrollTop - clientHeight < LOAD_MORE_DISTANCE) loadMore();
        }}
      >
        <span role="status" aria-live="polite" className="sr-only" data-testid="pod-announcement">
          {announcement}
        </span>
        {blocked && state.status !== "error" && (
          <p className="px-4 pt-2 text-xs text-status-warning" data-testid="pod-blocked">
            {blocked}{" "}
            <button type="button" className="text-status-link underline hover:no-underline" onClick={toSettings}>
              {SETTINGS_LABEL}
            </button>
          </p>
        )}
        {newWaiting && (
          <div className="pointer-events-none sticky top-2 z-10 flex h-0 justify-center">
            <Button variant="primary" icon={ArrowUpIcon} className="pointer-events-auto h-8 shadow-lg" onClick={showNew}>
              Show new items
            </Button>
          </div>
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
        {state.status === "error" && <ListError kind={state.error} online={online} blocked={blocked} onRetry={retry} onSettings={toSettings} />}
        {ready && searchHeld && items.length === 0 && (
          <div className="flex flex-col items-center gap-3 px-6 py-12 text-center text-sm text-base-fg/70 outline-none" tabIndex={-1} data-pod-focus-target>
            <span>Nothing found in the {checked} items checked so far.</span>
            <KeepSearching onClick={(event) => { focusPending.current = event.currentTarget; search.current.from = checked; keepSearching(); }} />
          </div>
        )}
        {ready && items.length === 0 && ready.hasMore && !ready.loadMoreFailed && !searchHeld && (
          <div className="flex justify-center py-12 outline-none" tabIndex={-1} data-pod-focus-target data-pod-focus-provisional>
            <LoadingSpinner className="h-8 w-8" />
            <span className="sr-only">Loading more items</span>
          </div>
        )}
        {ready && items.length === 0 && !ready.hasMore && !ready.pagingStopped && !(folder?.kind === "year" && ready.folders.length > 0) && (
          <div className="flex h-64 items-center justify-center px-6">
            <div className="flex max-w-sm flex-col items-center gap-2 text-center outline-none" tabIndex={-1} data-pod-focus-target>
              <div className="text-sm text-base-fg/70">{emptyTitle}</div>
              {!folder && !picker && ready.items.length === 0 && <PodEmptyDetail onCopyLibrary={toCopyLibrary} />}
              {ready.unreadable > 0 && <UnreadableNote count={ready.unreadable} />}
            </div>
          </div>
        )}
        {ready && items.length > 0 && (
          <div className="relative" style={{ height: layout.total }} data-testid="pod-grid">
            {/* One flat list: a tile keeps its element, picture and focus when items are added above it. */}
            {rows.flatMap((row) =>
              row.kind === "heading" ? [
                <h3 key={row.key} className="text-md absolute font-medium text-base-fg/70" style={{ top: row.top, left: GRID_PADDING, height: row.height }}>
                  {row.label}
                </h3>
              ] : (
                row.assets.map((asset, column) => (
                  <PodTile
                    key={podAssetKey(asset.ref)}
                    library={ready.library}
                    size={layout.tileSize}
                    sessionEnded={ready.library.sessionEnded?.bind(ready.library)}
                    asset={asset}
                    imageFit={imageFit}
                    onOpen={picker ? selection.toggle : show}
                    {...(picker
                      ? {
                          selected: selection.keys.has(podAssetKey(asset.ref)),
                          unavailable: selection.locked || (selection.full && !selection.keys.has(podAssetKey(asset.ref))),
                        }
                      : { onMenu: (item: PodAsset, at: { x: number; y: number }, opener: HTMLElement) => setMenu({ asset: item, at, opener }) })}
                    {...(canTick ? { onTick, ticked: tickedKeys.has(podAssetKey(asset.ref)), ticking } : {})}
                    style={{ top: row.top, left: GRID_PADDING + column * (layout.tileSize + layout.gap), width: layout.tileSize, height: layout.tileSize }}
                  />
                ))
              ),
            )}
          </div>
        )}
        {ready && (items.length > 0 || ready.loadMoreFailed || ready.pagingStopped) && (
          <div className="px-4 pb-4">
            {ready.loadingMore && (
              <div className="flex justify-center py-4">
                <LoadingSpinner className="h-8 w-8" />
              </div>
            )}
            {searchHeld && items.length > 0 && (
              <div className="flex items-center justify-center gap-3 py-4 text-xs text-base-fg/70">
                <span>{checked} items checked so far.</span>
                <KeepSearching onClick={() => { if (statusRef.current) statusRef.current.focus(); else scrollRef.current?.querySelector<HTMLElement>("[data-pod-tile] button")?.focus({ preventScroll: true }); search.current.from = checked; keepSearching(); }} />
              </div>
            )}
            {ready.loadMoreFailed && (
              <div className="flex items-center justify-center gap-3 py-4 text-xs text-base-fg/70" role="alert" tabIndex={-1} data-pod-focus-target>
                <span>{ready.loadMoreError === "sign-in" ? `${SIGNED_OUT_TITLE}.` : ready.loadMoreError === "forbidden" ? "Your pod refused access." : "Couldn't load more."}</span>
                {ready.loadMoreError === "sign-in" && (
                  <button type="button" className="text-status-link underline hover:no-underline" onClick={toSettings}>
                    {SETTINGS_LABEL}
                  </button>
                )}
                <button
                  type="button"
                  className="text-status-link underline hover:no-underline"
                  onClick={(event) => {
                    if (items.length === 0) focusPending.current = event.currentTarget;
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

      {!picker && (ticking || (!open && actions.job)) && (
        <div className="row-start-3 overflow-y-auto">
          {!open && actions.job && (
            <div className="border-t border-ui-panel-border bg-ui-panel px-4 py-3 [@media(max-height:420px)]:py-1">
              <PodJobLine job={actions.job} onCancel={actions.cancel} onDismiss={actions.dismiss} />
            </div>
          )}
          {ticking && <PodSelectionBar ticked={ticked} actions={actions} onClear={letGo} escape={!open && !menu} />}
        </div>
      )}
      {picker && <PodPickerFooter picker={picker} picked={selection.picked} clear={selection.clear} setLocked={selection.setLocked} announce={announceImport} />}
      {menu && (
        <PodItemMenu
          asset={menu.asset}
          at={menu.at}
          actions={actions.actionsFor(menu.asset)}
          busy={actions.job?.status === "working"}
          onOpen={() => show(menu.asset)}
          onClose={() => {
            menu.opener.focus();
            setMenu(null);
          }}
        />
      )}
      {ready && open && (
        <PodViewer
          library={ready.library}
          asset={open}
          actions={actions}
          onClose={() => setOpen(null)}
          onClosed={() => focusTile(lastOpen.current)}
          onPrevious={step(openIndex - 1)}
          onNext={openIndex >= 0 ? step(openIndex + 1) : undefined}
        />
      )}
    </PodPanelFrame>
  );
}

function stopShowing(library: PodLibrary): void {
  const left = (showing.get(library) ?? 1) - 1;
  if (left > 0) return void showing.set(library, left);
  showing.delete(library);
  for (const loader of [library.tileLoader, library.originalTileLoader, library.viewerLoader]) {
    loader?.purge();
    loader?.resume();
  }
}

/** A failed listing. While a read was refused for an address, that is the reason given, not a generic one. */
function ListError({ kind, online, blocked, onRetry, onSettings }: { kind: Parameters<typeof describeListError>[0]; online: boolean; blocked: string | null; onRetry: () => void; onSettings: () => void }) {
  const { title, detail } = describeListError(kind, online);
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
        <div className="flex gap-2">
          {(blocked || isForSettings(kind)) && <PodStateButton onClick={onSettings}>{SETTINGS_LABEL}</PodStateButton>}
          {kind !== "listing-loop" && kind !== "not-connected" && <PodStateButton onClick={onRetry}>Retry</PodStateButton>}
        </div>
      </div>
    </div>
  );
}

/** What the live region says about a loaded list: folders and items, or that it is empty. */
function KeepSearching({ onClick }: { onClick: (event: MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <button type="button" className="text-status-link underline hover:no-underline" onClick={onClick}>
      Keep searching
    </button>
  );
}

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
  const crumb = "rounded-[3px] px-1 text-status-link underline hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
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
