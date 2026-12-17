import type { MediaErrorCode } from "@jeswr/pod-media-loader";
import type { PodAssetsErrorKind } from "@storyteller/pod-gallery";
import type { PodSaveErrorKind } from "@storyteller/pod-gallery/media";

/** Why pod items cannot be used yet. Shown wherever an action is turned off for a pod item. */
export const VIEW_ONLY_NOTE =
  "Items from your pod are view-only for now: they can't be used in a generation, dragged into a scene or board, or deleted from here.";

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

export function describeListError(kind: PodAssetsErrorKind): { title: string; detail: string } {
  switch (kind) {
    case "listing-loop":
      return { title: LISTING_LOOP_TITLE, detail: REFRESH_LIST_DETAIL };
    case "offline":
      return { title: "Your pod can't be reached", detail: "Check your connection. This list reloads when you're back online, or when you press Retry." };
    case "sign-in":
      return { title: "Sign in to your pod again", detail: "Your pod session has ended. Open Settings, under Solid pod, and choose Sign in again; this list reloads when you press Retry." };
    case "forbidden":
      return { title: "Your pod refused access", detail: "This account is not allowed to read the library. Settings, under Solid pod, shows which account is connected and lets you sign in again." };
    case "not-connected":
      return { title: "No pod is connected", detail: "Connect a pod from Settings, under Solid pod." };
    case "code-unavailable":
      // Not the pod's fault: nothing was read from it.
      return {
        title: "ArtCraft couldn't load its pod features",
        detail: "The code that reads your pod could not be loaded, so your pod was not read. Reopen ArtCraft to try again.",
      };
    default:
      return { title: "Couldn't read your pod library", detail: "Try again in a moment." };
  }
}

/** "My pod" while the session has ended: nothing can be read until the person signs in again. */
export const SIGNED_OUT_TITLE = "Sign in to your pod again";
export const SIGNED_OUT_DETAIL =
  "Your pod session has ended, so ArtCraft stopped reading your pod. Nothing opened your browser. Sign in again to see your pod here; ArtCraft first asks you to confirm in a separate dialog and reloads this window.";
/**
 * The same while the window is just not connected (a stored sign-in that could not be restored,
 * as when the provider cannot be reached at launch), which the session does not call ended.
 */
export const NOT_CONNECTED_DETAIL =
  "ArtCraft is not connected to your pod, so it is not reading your pod. Nothing opened your browser. Sign in to see your pod here; ArtCraft first asks you to confirm in a separate dialog and reloads this window.";

/** "My pod" while no pod request can carry the person's credentials; the reason comes from the app. */
export const STORAGE_UNKNOWN_TITLE = "Your pod can't be read as you";

/** "My pod" while a pod window is part-way through signing in. */
export const SIGN_IN_STEP_TITLE = "Finish signing in to your pod";

export const EMPTY_TITLE = "Nothing in your pod yet";
/** A folder of the pod library with nothing in it that this view can show. */
export const EMPTY_FOLDER_TITLE = "Nothing in this folder";
/** The first step of the folder path: the whole pod library. */
export const LIBRARY_ROOT_LABEL = "Library";
export const EMPTY_DETAIL =
  "ArtCraft saves a copy of new generations, uploads and edits to your pod while it is connected. Settings, under Solid pod, shows what has been copied so far.";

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

/** "Save to your computer" in the pod viewer. Each sentence says plainly whether anything was saved. */
export const SAVE_LABEL = "Save to your computer";
export const SAVING_TEXT = "Reading the file from your pod. ArtCraft then asks where to save it";
export const SAVED_TEXT = "Saved to your computer.";

/** What a failed save says, per closed kind. `maxBytes` is the cap the file was measured against. */
export function describeSaveError(kind: PodSaveErrorKind, maxBytes: number): string {
  switch (kind) {
    case "sign-in":
      return `${SESSION_ENDED_MEDIA}. Your pod session ended, so nothing was saved.`;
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
