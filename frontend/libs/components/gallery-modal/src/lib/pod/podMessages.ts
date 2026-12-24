import type { MediaErrorCode } from "@jeswr/pod-media-loader";
import type { PodAssetsErrorKind, PodDeleteOutcome } from "@storyteller/pod-gallery";
import type { PodSaveErrorKind } from "@storyteller/pod-gallery/media";

/** "1 item", "3 items". */
export const countOf = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Short, fixed sentences per closed error code. No pod text, URL or server message is ever shown. */
export function describeMediaError(code: MediaErrorCode): string {
  switch (code) {
    case "over-budget":
      return "Waiting for room to load";
    case "too-large":
      return "Too large to preview";
    case "unsupported-type":
      return "This file type can't be previewed";
    case "offline":
      return "Can't reach your pod";
    case "not-found":
      return "File not found in your pod";
    case "forbidden":
      return "Your pod refused access";
    case "aborted":
    case "purged":
      return "Not loaded";
    default:
      return "Couldn't load this file";
  }
}

/** What a tile or the viewer says when a read failed and the session has ended or been refused. */
export const SESSION_ENDED_MEDIA = "Sign in to your pod again";

/** Reads whose failure is explained by an ended session: the loaders report it as offline or refused. */
export function mayBeSessionEnd(code: MediaErrorCode | undefined): boolean {
  return code === "offline" || code === "forbidden" || code === "failed";
}

/** The loader refused the file itself (too many pixels, too big, not an image): the tile shows its name instead. */
export function isFileRefusal(code: MediaErrorCode | undefined): boolean {
  return code === "too-large" || code === "unsupported-type" || code === "out-of-scope";
}

/** Failures a second attempt can cure: the tile offers "Try again" for these. */
export function isRetryable(code: MediaErrorCode | undefined): boolean {
  return code === "over-budget" || code === "offline" || code === "failed" || code === "forbidden";
}

export const LISTING_LOOP_TITLE = "Your pod's listing of this folder repeats itself, so loading stopped";
export const REFRESH_LIST_DETAIL = "Use Refresh list to try again.";

/** `online`: whether this computer has a network, so that a pod that is down is not blamed on the person's internet. */
export function describeListError(kind: PodAssetsErrorKind, online = true): { title: string; detail: string } {
  switch (kind) {
    case "listing-loop":
      return { title: LISTING_LOOP_TITLE, detail: REFRESH_LIST_DETAIL };
    case "offline":
      return online
        ? { title: "Your pod is not answering", detail: "Your work is safe in ArtCraft, and new work is copied when your pod is back. ArtCraft keeps trying to open this list." }
        : { title: "You are offline", detail: "Your pod opens here again when you are back online." };
    case "sign-in":
      return { title: SIGNED_OUT_TITLE, detail: "Sign in again in Settings to see what is in it." };
    case "forbidden":
      return { title: "Your pod refused access", detail: "The account you are signed in with may not open this library. Settings shows which account that is." };
    case "not-connected":
      return { title: "No pod is connected", detail: "Connect your pod in Settings." };
    case "code-unavailable":
      // Not the pod's fault: nothing was read from it.
      return {
        title: "ArtCraft couldn't load its pod features",
        detail: "Your pod was not read. Reopen ArtCraft to try again.",
      };
    default:
      return { title: "Couldn't read your pod library", detail: "ArtCraft keeps trying by itself." };
  }
}

/** Failures that Settings can explain or cure: a button leads there. */
export function isForSettings(kind: PodAssetsErrorKind): boolean {
  return kind === "sign-in" || kind === "forbidden" || kind === "not-connected";
}
export const SETTINGS_LABEL = "Open Settings";

/** "My pod" while the session has ended: nothing can be read until the person signs in again. */
export const SIGNED_OUT_TITLE = "You have been signed out of your pod";
const SIGN_IN_AGAIN = "Sign in again to see what is in it. ArtCraft asks you to confirm first, then reloads, so save your work.";
export const SIGNED_OUT_DETAIL = SIGN_IN_AGAIN;
/** The same after a stored sign-in could not be restored (the provider out of reach at launch): not called signed out. */
export const NOT_CONNECTED_TITLE = "ArtCraft is not connected to your pod right now";
export const NOT_CONNECTED_DETAIL = SIGN_IN_AGAIN;

/** "My pod" while no pod request can carry the person's credentials; the reason comes from the app. */
export const STORAGE_UNKNOWN_TITLE = "ArtCraft cannot find your pod's storage";

/** "My pod" while a pod window is part-way through signing in. */
export const SIGN_IN_STEP_TITLE = "Finish signing in to your pod";

export const EMPTY_TITLE = "Nothing in your pod yet";
/** A folder of the pod library with nothing in it that this view can show. */
export const EMPTY_FOLDER_TITLE = "Nothing in this folder";
/** The first step of the folder path: the whole pod library. */
export const LIBRARY_ROOT_LABEL = "Library";
/** Said when something was saved to the pod and is not in the list on screen yet. */
export const NEW_ITEMS_TEXT = "There are new items in your pod.";
export const EMPTY_DETAIL = "What you make from now on appears here.";
export const COPYING_LIBRARY_DETAIL = "Your ArtCraft library is being copied. The first items appear here soon.";
export const COPY_LIBRARY_LABEL = "Copy my library to my pod";

const UNDATED = "Undated";

/** A sortable local-day key ("2026-06-01"), or "" for an item with no usable date. */
export function dayKey(createdAt: string | null): string {
  if (!createdAt) return "";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The day heading for a group of tiles, in the same style as the ArtCraft library's. */
export function dayHeading(createdAt: string | null, now: Date = new Date()): string {
  if (!createdAt) return UNDATED;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return UNDATED;
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** "Save to computer" in the pod viewer. Each sentence says plainly whether anything was saved. */
export const SAVE_LABEL = "Save to computer";
export const SAVING_TEXT = "Reading the file from your pod";
export const SAVED_TEXT = "Saved to your computer.";
export const SAVE_STOPPED = "The save was stopped because another pod or account is shown now.";

/** What a failed save says, per closed kind. `maxBytes` is the cap the file was measured against. */
export function describeSaveError(kind: PodSaveErrorKind, maxBytes: number): string {
  switch (kind) {
    case "sign-in":
      return `${SESSION_ENDED_MEDIA}. Nothing was saved.`;
    case "too-large":
      return `This file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB, the most ArtCraft saves from your pod. Nothing was saved.`;
    case "offline":
      return "Can't reach your pod. Nothing was saved.";
    case "forbidden":
      return "Your pod refused access to this file. Nothing was saved.";
    case "not-found":
      return "File not found in your pod. Nothing was saved.";
    case "busy":
      return "ArtCraft is still reading another file from your pod. Nothing was saved; try again in a moment.";
    case "write-failed":
      return "ArtCraft couldn't write the file to your computer. Nothing was saved.";
    case "write-unconfirmed":
      // The request may have reached the app and the file may be in place.
      return "ArtCraft couldn't tell whether the file was saved. Check the place you chose before trying again.";
    case "unavailable":
      return "ArtCraft couldn't start this save. Nothing was saved.";
    default:
      return "Couldn't read this file from your pod. Nothing was saved.";
  }
}

/** Deleting from the pod. Whether ArtCraft holds a copy is not known here, so it is not claimed. */
export const DELETE_LABEL = "Delete from pod";
export const DELETE_TITLE = "Delete this from your pod?";
export const DELETE_DETAIL = "The file and its details are removed from your pod. If your ArtCraft library has a copy, that copy stays, and ArtCraft on another computer may copy it to your pod again.";
export const BOARDS_UNKNOWN = "ArtCraft could not check whether a mood board uses it.";

/** What the person's mood boards lose. Board names are the person's own words: shown as text only. */
export function describeBoardsLosing(names: readonly string[]): string {
  if (names.length === 0) return "";
  const which = names.length === 1 ? `your mood board "${names[0]}"` : `${names.length} of your mood boards, including "${names[0]}"`;
  return `It is on ${which}. A board opened from your pod can no longer show it.`;
}
export const DELETING_TEXT = "Deleting from your pod";

/** The viewer has moved on to another item by the time a deletion is reported, so the text names the one that went. */
export function describeDelete(outcome: PodDeleteOutcome, name: string): string {
  switch (outcome) {
    case "deleted":
      return `Deleted "${name}" from your pod.`;
    case "finishing":
      return `Your pod didn't confirm that "${name}" was deleted. ArtCraft will finish it when it can reach your pod.`;
    case "shared":
      return "Another ArtCraft account on this computer uses this file, so it was not deleted.";
    case "busy":
      return "ArtCraft is still copying this item. Nothing was deleted; try again in a moment.";
    default:
      return "Couldn't delete this from your pod. Nothing was deleted.";
  }
}
