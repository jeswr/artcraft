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

export const SAVE_FOLDER_HINT = "Choose one folder. Files with the same name get a number.";
export const CHOOSING_FOLDER = "Choose a folder for these files";
export const FOLDER_FAILED = "ArtCraft couldn’t open the folder for these files. Nothing was saved.";
export const describeSavingMany = (index: number, total: number): string => `Saving ${index} of ${total}`;

/** What came of saving several items. `stopped` means the person cancelled the job. */
export function describeSaveMany({ total, saved, stopped, errors, stillSelected }: { total: number; saved: number; stopped: boolean; errors: readonly PodSaveErrorKind[]; stillSelected: boolean }): string {
  if (saved === total) return `Saved ${countOf(total, "item")} to your computer.`;
  const parts = [`${stopped ? "Stopped. " : ""}Saved ${saved} of ${countOf(total, "item")} to your computer.`];
  const unconfirmed = errors.filter((kind) => kind === "write-unconfirmed").length;
  const tooLarge = errors.filter((kind) => kind === "too-large").length;
  const others = errors.length - unconfirmed - tooLarge;
  const untried = total - saved - errors.length;
  if (others > 0) parts.push(`${others} could not be saved.`);
  if (errors.includes("sign-in")) parts.push(`${SESSION_ENDED_MEDIA}.`);
  else if (errors.includes("offline")) parts.push("Can't reach your pod.");
  else if (errors.includes("unavailable")) parts.push("Choose a folder again to save the rest.");
  else if (errors.includes("write-failed")) parts.push("Check that you can save to that folder and have enough space.");
  if (tooLarge > 0) parts.push(`${tooLarge} ${tooLarge === 1 ? "was" : "were"} too large to save from here.`);
  if (unconfirmed > 0) parts.push(`ArtCraft couldn't tell whether ${unconfirmed} of them ${unconfirmed === 1 ? "was" : "were"} saved. Check your folder before retrying.`);
  if (!stopped && untried > 0) parts.push(`${untried} ${untried === 1 ? "was" : "were"} skipped.`);
  if (stillSelected) parts.push(unconfirmed > 0 ? "Files without a confirmed save are still selected." : "What was not saved is still selected.");
  return parts.join(" ");
}

/** Deleting from the pod. Whether ArtCraft holds a copy is not known here, so it is not claimed. */
export const DELETE_LABEL = "Delete from pod";
const TITLE_NAME_LENGTH = 60;
export function deleteTitle(names: readonly string[]): string {
  if (names.length !== 1) return `Delete ${countOf(names.length, "item")} from your pod?`;
  const name = Array.from(names[0]!);
  return `Delete "${name.length > TITLE_NAME_LENGTH ? `${name.slice(0, TITLE_NAME_LENGTH).join("").trimEnd()}…` : names[0]}" from your pod?`;
}
export const deleteDetail = (count: number): string =>
  `You can only delete files ArtCraft copied from this computer. You cannot undo this. ${count === 1 ? "If it is also in your ArtCraft library, it stays there." : "Items in your ArtCraft library stay there."} Any 3D scene copies stay in your pod.`;
/** Behind a line of its own: it matters only to someone with ArtCraft on two computers. */
export const OTHER_COMPUTER_TITLE = "If you use ArtCraft on another computer";
export const otherComputerDetail = (count: number): string => `ArtCraft there may copy ${count === 1 ? "it" : "them"} to your pod again.`;
export const boardsUnknown = (count: number): string => `ArtCraft could not check whether a mood board uses ${count === 1 ? "it" : "them"}.`;

/** What the person's mood boards lose. Board names are the person's own words: shown as text only. */
export function describeBoardsLosing(names: readonly string[], count = 1): string {
  if (names.length === 0) return "";
  const which = names.length === 1 ? `your mood board "${names[0]}"` : `${names.length} of your mood boards, including "${names[0]}"`;
  const boards = names.length === 1 ? "that board" : "those boards";
  return count === 1 ? `It is on ${which}, and will be missing from ${boards} when you open ${names.length === 1 ? "it" : "them"} from your pod.` : `Some are on ${which}, and will be missing from ${boards} when you open ${names.length === 1 ? "it" : "them"} from your pod.`;
}
export const describeDeletingMany = (index: number, total: number): string => `Deleting ${index} of ${total} from your pod`;

/** What came of deleting several items; every item is counted once. */
export function describeDeleteMany({ total, outcomes, stopped }: { total: number; outcomes: readonly PodDeleteOutcome[]; stopped: boolean }): string {
  const of = (outcome: PodDeleteOutcome) => outcomes.filter((one) => one === outcome).length;
  const deleted = of("deleted");
  if (deleted === total) return `Deleted ${countOf(total, "item")} from your pod.`;
  const parts = [`${stopped ? "Stopped. " : ""}Deleted ${deleted} of ${countOf(total, "item")} from your pod.`];
  if (of("finishing") > 0) parts.push(`Your pod didn't confirm ${of("finishing")} more. ArtCraft will finish that when it can reach your pod.`);
  if (of("shared") > 0) parts.push(`${of("shared")} not deleted, because another ArtCraft account on this computer uses the file.`);
  if (of("unverified") > 0) parts.push(`${of("unverified")} kept because ArtCraft has no record of copying ${of("unverified") === 1 ? "it" : "them"} from this computer.`);
  if (of("busy") > 0) parts.push(`${of("busy")} not deleted, because ArtCraft is still copying; try again in a moment.`);
  if (of("failed") > 0) parts.push(`${of("failed")} could not be deleted.`);
  if (deleted + of("finishing") < total) parts.push("What was not deleted is still selected.");
  return parts.join(" ");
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
    case "unverified":
      return "This file stayed in your pod. ArtCraft has no record of copying it from this computer.";
    case "busy":
      return "ArtCraft is still copying this item. Nothing was deleted; try again in a moment.";
    default:
      return "Couldn't delete this from your pod. Nothing was deleted.";
  }
}
