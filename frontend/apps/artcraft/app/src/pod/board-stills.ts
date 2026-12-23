// AUTHORED-BY Claude Opus 5.6
import { mintPodAssetRef, type PodAsset, type PodLibrary, PodLibraryOpenError } from "@storyteller/pod-gallery";
import { readPodMediaRef } from "@storyteller/pod-mirror";
import type { ExternalMediaTarget, ExternalPicture } from "@storyteller/ui-moodboard";
import type { drawPodStill } from "@storyteller/pod-gallery/media";

/**
 * The pictures of a mood board that are only on the person's pod, as the board draws them: read
 * through the pod library's loaders, painted onto canvases (`drawPodStill`), and never held as a URL.
 * One picture placed several times is read once. Nothing here can write, upload or name a hosted item.
 */
export interface BoardStills {
  /** Reports the picture now and on every change until released. A picture nothing shows is dropped first when room is needed. */
  watch(target: ExternalMediaTarget, onChange: (picture: ExternalPicture) => void): () => void;
  /** The pod item behind a target, for its whole file and for adding it to the library. */
  asset(target: ExternalMediaTarget, signal?: AbortSignal): Promise<BoardAssetResult>;
  /** Tries the pictures that failed for a reason that can pass (being offline, for one) again. */
  retryFailed(): void;
  /** Stops every read and forgets every picture: the account changed or the page went. */
  dispose(): void;
}

export type BoardAssetResult = { ok: true; value: PodAsset; library: PodLibrary } | { ok: false; note: string; again: boolean };

export interface BoardStillsDeps {
  open(): Promise<PodLibrary>;
  /** Loaded on first use, with the rest of the pod code. */
  draw(): Promise<typeof drawPodStill>;
}

export const STILL_TEXT = {
  neverSaved: "Not saved to your pod",
  gone: "No longer on your pod",
  signIn: "Sign in to your pod to see this",
  refused: "Your pod refused access",
  offline: "Can't reach your pod",
  tooLarge: "Too large to show here",
  unsupported: "This file can't be shown",
  failed: "Couldn't load this from your pod",
  video: "Video. Open it to play.",
} as const;

/** Descriptions and pictures read at the same time. */
const MAX_JOBS = 4;
/** Pixels kept painted for pictures nothing shows any more (about 96 MB). Pictures on screen are always kept. */
const IDLE_PIXELS = 24_000_000;

const LOADING: ExternalPicture = { drawable: null, note: null };

/** The longest side to paint at: smaller when a board has many pictures, so they fit in memory together. */
export const stillEdge = (shown: number): number => (shown <= 24 ? 1024 : shown <= 150 ? 512 : 256);

type Problem = { note: string; again: boolean };
const say = (note: string, again = false): Problem => ({ note, again });

/** The words for a closed error code. No pod text, address or server message is ever shown. */
export function stillProblem(code: string, sessionEnded: boolean): Problem {
  if (sessionEnded && (code === "offline" || code === "forbidden" || code === "failed")) return say(STILL_TEXT.signIn);
  switch (code) {
    case "not-found":
      return say(STILL_TEXT.gone);
    case "sign-in":
    case "not-connected":
      return say(STILL_TEXT.signIn);
    case "forbidden":
      return say(STILL_TEXT.refused, true);
    case "offline":
      return say(STILL_TEXT.offline, true);
    case "too-large":
      return say(STILL_TEXT.tooLarge);
    case "unsupported-type":
      return say(STILL_TEXT.unsupported);
    default:
      return say(STILL_TEXT.failed, true);
  }
}

/** The pod address of a target's description, or null when its picture was never on the pod. */
export function descriptionOf(target: ExternalMediaTarget): string | null {
  const ref = readPodMediaRef({ ...target.podRef });
  return ref && "asset" in ref ? ref.asset.slice(0, -"#it".length) : null;
}

/** `stopped`: the loader was emptied under the read, which says nothing about the picture. */
type Loaded = { drawable: HTMLCanvasElement } | (Problem & { stopped?: true });
const emptiedLoader = (code: string): boolean => code === "aborted" || code === "purged";

interface Entry {
  readonly target: ExternalMediaTarget;
  readonly watchers: Set<(picture: ExternalPicture) => void>;
  picture: ExternalPicture;
  again: boolean;
  /** The read under way or waiting; null when settled. */
  job: AbortController | null;
  usedAt: number;
}

export function createBoardStills(deps: BoardStillsDeps): BoardStills {
  const entries = new Map<string, Entry>();
  const waiting: { signal: AbortSignal; run: () => Promise<void> }[] = [];
  let running = 0;
  let clock = 0;

  const pump = () => {
    while (running < MAX_JOBS && waiting.length > 0) {
      const job = waiting.shift()!;
      if (job.signal.aborted) continue;
      running++;
      void job.run().finally(() => {
        running--;
        pump();
      });
    }
  };

  const show = (entry: Entry, picture: ExternalPicture) => {
    entry.picture = picture;
    for (const watcher of [...entry.watchers]) watcher(picture);
  };

  /** Drops painted pictures nothing shows, the longest unused first, until they fit. */
  const trim = () => {
    const idle = [...entries].filter(([, entry]) => entry.watchers.size === 0 && !entry.job).sort((a, b) => b[1].usedAt - a[1].usedAt);
    let pixels = 0;
    for (const [key, entry] of idle) {
      const { drawable } = entry.picture;
      pixels += drawable ? drawable.width * drawable.height : 0;
      if (drawable && pixels <= IDLE_PIXELS) continue;
      free(entry);
      entries.delete(key);
    }
  };

  const asset: BoardStills["asset"] = async (target, signal) => {
    const description = descriptionOf(target);
    if (description === null) return { ok: false, ...say(STILL_TEXT.neverSaved) };
    let library: PodLibrary;
    try {
      library = await deps.open();
    } catch (error) {
      return { ok: false, ...stillProblem(error instanceof PodLibraryOpenError ? error.kind : "failed", false) };
    }
    const found = await library.source.get(mintPodAssetRef(description), signal);
    if (!found.ok) return { ok: false, ...stillProblem(found.error, library.sessionEnded?.() === true) };
    // The board says what it holds; the pod item has to be that.
    if (found.value.kind !== target.kind) return { ok: false, ...say(STILL_TEXT.unsupported) };
    return { ok: true, value: found.value, library };
  };

  /** Large files wait for each other here, outside the jobs, so they never hold up the other pictures. */
  let large: Promise<unknown> = Promise.resolve();

  const load = async (entry: Entry, signal: AbortSignal): Promise<Loaded | { large(): Promise<Loaded> }> => {
    const found = await asset(entry.target, signal);
    if (!found.ok) return found;
    const { library, value } = found;
    const draw = await deps.draw();
    const maxEdge = stillEdge([...entries.values()].filter((e) => e.watchers.size > 0).length);
    const problem = (code: string) => stillProblem(code, library.sessionEnded?.() === true);
    if (value.thumbnail) {
      const small = await draw(library.tileLoader, value.thumbnail, { maxEdge, signal });
      if (small.ok) return { drawable: small.value };
      if (emptiedLoader(small.error)) return { ...problem(small.error), stopped: true };
      const why = problem(small.error);
      // A thumbnail that is missing or refused is not the picture's fault: the file itself is next.
      if (why.again || why.note === STILL_TEXT.signIn) return why;
    }
    // A whole video is not read just to show one frame of it.
    if (value.kind === "video") return say(STILL_TEXT.video);
    // The loader for originals drawn small: its limits allow for several at once. A larger file is read
    // by the viewer's loader, one at a time.
    const small = library.originalTileLoader;
    const read = async (loader: PodLibrary["viewerLoader"]): Promise<Loaded & { code?: string }> => {
      const whole = await draw(loader, value.content, { maxEdge, signal });
      return whole.ok ? { drawable: whole.value } : { ...problem(whole.error), code: whole.error, ...(emptiedLoader(whole.error) ? { stopped: true as const } : {}) };
    };
    if (small) {
      const drawn = await read(small);
      if (drawn.code !== "too-large") return drawn;
    }
    return { large: () => read(library.viewerLoader) };
  };

  const finish = (entry: Entry, job: AbortController, result: Loaded) => {
    if (job.signal.aborted) {
      if ("drawable" in result) emptied(result.drawable);
      return;
    }
    entry.job = null;
    if ("drawable" in result) show(entry, { drawable: result.drawable, note: null });
    else {
      entry.again = result.again;
      show(entry, { drawable: null, note: result.note, ...(result.again ? { retry: () => start(entry) } : {}) });
    }
    trim();
  };

  const start = (entry: Entry) => {
    if (entry.job) return;
    const job = new AbortController();
    entry.job = job;
    entry.again = false;
    show(entry, LOADING);
    waiting.push({
      signal: job.signal,
      run: async () => {
        const failed = () => say(STILL_TEXT.failed, true);
        // Closing the gallery empties the loaders it shares with the boards: read again, once.
        const again = <T extends object>(result: T) => "stopped" in result && !job.signal.aborted;
        let result = await load(entry, job.signal).catch(failed);
        if (again(result)) result = await load(entry, job.signal).catch(failed);
        if (!("large" in result)) return finish(entry, job, result);
        const { large: read } = result;
        large = large.then(async () => {
          if (job.signal.aborted) return;
          let drawn: Loaded = await read().catch(failed);
          if (again(drawn)) drawn = await read().catch(failed);
          finish(entry, job, drawn);
        });
      },
    });
    pump();
  };

  return {
    asset,
    watch(target, onChange) {
      const description = descriptionOf(target);
      if (description === null) {
        onChange({ drawable: null, note: STILL_TEXT.neverSaved });
        return () => undefined;
      }
      const key = `${target.kind} ${description}`;
      let entry = entries.get(key);
      if (!entry) entries.set(key, (entry = { target, watchers: new Set(), picture: LOADING, again: false, job: null, usedAt: 0 }));
      const mine = entry;
      // A wrapper, so the same callback given twice is two watchers.
      const watcher = (picture: ExternalPicture) => onChange(picture);
      mine.watchers.add(watcher);
      if (!mine.job && !mine.picture.drawable && (!mine.picture.note || mine.again)) start(mine);
      else onChange(mine.picture);
      return () => {
        if (!mine.watchers.delete(watcher) || mine.watchers.size > 0) return;
        mine.usedAt = ++clock;
        if (mine.job) {
          mine.job.abort();
          mine.job = null;
          if (entries.get(key) === mine) entries.delete(key);
        }
        trim();
      };
    },
    retryFailed() {
      for (const entry of entries.values()) if (entry.again && entry.watchers.size > 0) start(entry);
    },
    dispose() {
      for (const entry of entries.values()) {
        entry.job?.abort();
        entry.job = null;
        entry.watchers.clear();
        free(entry);
      }
      entries.clear();
      waiting.length = 0;
    },
  };
}

function free(entry: Entry) {
  const { drawable } = entry.picture;
  entry.picture = LOADING;
  if (drawable) emptied(drawable);
}

/** Gives the canvas's memory back now instead of when it is collected. */
function emptied(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}
