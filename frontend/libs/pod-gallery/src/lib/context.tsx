import { createContext, type ReactNode, useContext } from 'react';
import type { PodLibrary } from './library.js';
import type { PodDiskSaver } from './saveFile.js';
import type { PodAsset } from './types.js';

/** What the gallery needs to reach the pod library of the connected account. */
export interface PodGalleryAccess {
  /** The signed-in WebID. A different one is a different account: a new access object. */
  readonly sessionKey: string;
  open(): Promise<PodLibrary>;
  /**
   * Set when the account is connected but no pod request can carry its credentials (no storage was
   * found for the WebID): the sentence Settings shows for the reason. "My pod" shows it instead of
   * the library, reads nothing and offers no sign-in, which would not help.
   */
  readonly storageUnknown?: string;
  /** With `storageUnknown`: a message the person can send to the people who run the pod, where they can cure it. */
  readonly supportMessage?: string;
}

/**
 * A pod window whose session has ended: the pod cannot be read, but the person can sign in again.
 * The gallery keeps "My pod" and says so there, instead of quietly showing the ArtCraft library.
 */
export interface PodGallerySignedOut {
  /** The person's click on "Sign in again". Never called by anything else. */
  signInAgain(): void;
  /** True while the app is asking the person in its dialog: the button waits. */
  readonly asking?: boolean;
  /** What came of the last press, in words, when it did not lead to a sign-in. */
  readonly problem?: string | null;
  /** False when pressing again cannot help (the app's limit for this run is reached). Default true. */
  readonly canPress?: boolean;
  /** Set where no sign-in at the window's address ever worked, so it may be the wrong one: leads to typing another. */
  readonly anotherAddress?: (() => void) | null;
  /**
   * Set while a pod window is part-way through signing in (after "Sign in again" reloaded it, for
   * example). "My pod" then shows this step instead of "Sign in again".
   */
  readonly step?: PodGallerySignInStep | null;
  /**
   * True only when a connected session ended (it can no longer read the pod). Otherwise the window
   * is just not connected: nothing was stored, or a stored sign-in could not be restored at launch
   * (the provider could not be reached), which the session does not tell apart (webview round 11, R11-2).
   */
  readonly ended?: boolean;
}

/** One step of a sign-in in progress, as "My pod" shows it. */
export interface PodGallerySignInStep {
  /** What is happening, in words. */
  readonly status: string;
  /** The next step when it is the person's: called only from their click. */
  readonly action?: { readonly label: string; press(): void } | null;
}

const PodGalleryContext = createContext<PodGalleryAccess | null>(null);
const PodGallerySignedOutContext = createContext<PodGallerySignedOut | null>(null);
const PodGalleryBlockedContext = createContext<string | null>(null);
const PodDiskSaverContext = createContext<PodDiskSaver | null>(null);

/**
 * Offers "My pod" below it. Without a connected pod `access` is null; `signedOut` is set when the
 * session ended and can be signed in to again. With neither, nothing pod-related renders.
 * `blocked` is the sentence "My pod" shows while one of its reads was refused because this window
 * may not contact the address it needed yet; it is kept apart from `access` so that it appearing
 * does not reload the library. `diskSaver` is the app's way to save a pod item's bytes to the person's
 * computer; it is offered only while a pod is connected, and without it the viewer offers no save.
 */
export function PodGalleryProvider({
  access,
  signedOut = null,
  blocked = null,
  diskSaver = null,
  children,
}: {
  access: PodGalleryAccess | null;
  signedOut?: PodGallerySignedOut | null;
  blocked?: string | null;
  diskSaver?: PodDiskSaver | null;
  children: ReactNode;
}) {
  return (
    <PodGalleryContext.Provider value={access}>
      <PodGallerySignedOutContext.Provider value={access ? null : signedOut}>
        <PodGalleryBlockedContext.Provider value={access ? blocked : null}>
          <PodDiskSaverContext.Provider value={access ? diskSaver : null}>{children}</PodDiskSaverContext.Provider>
        </PodGalleryBlockedContext.Provider>
      </PodGallerySignedOutContext.Provider>
    </PodGalleryContext.Provider>
  );
}

/** Set only while a pod is connected and one of "My pod"'s reads was refused for an address. */
export function usePodGalleryBlocked(): string | null {
  return useContext(PodGalleryBlockedContext);
}

export function usePodGalleryAccess(): PodGalleryAccess | null {
  return useContext(PodGalleryContext);
}

/** Set only while no pod is connected and the session can be signed in to again. */
export function usePodGallerySignedOut(): PodGallerySignedOut | null {
  return useContext(PodGallerySignedOutContext);
}

/** The app's saver while a pod is connected and the app can save files; otherwise null (no save is offered). */
export function usePodDiskSaver(): PodDiskSaver | null {
  return useContext(PodDiskSaverContext);
}

/**
 * What came of deleting an item from the pod. `deleted`: it is gone from the pod. `finishing`: the
 * deletion was started and is completed later. `shared`: another ArtCraft account on this computer uses
 * the same file, so it was kept. `busy`: ArtCraft is working on the item. `unverified`: no record of
 * having created the copy. `failed`: nothing was deleted.
 */
export type PodDeleteOutcome = 'deleted' | 'finishing' | 'shared' | 'busy' | 'unverified' | 'failed';

/** Deletes one item from the pod. Called only after the person confirmed it. */
export interface PodDeleter {
  (asset: PodAsset): Promise<PodDeleteOutcome>;
  /** The names of the mood boards on this computer that show the item, for the question asked first. */
  boardsShowing?(asset: PodAsset): Promise<readonly string[]>;
}

const PodDeleterContext = createContext<PodDeleter | null>(null);

/** The app's way to delete a pod item, provided by whatever keeps the record of the copies. Null: no delete is offered. */
export function PodDeleterProvider({ deleter, children }: { deleter: PodDeleter | null; children: ReactNode }) {
  return <PodDeleterContext.Provider value={deleter}>{children}</PodDeleterContext.Provider>;
}

export function usePodDeleter(): PodDeleter | null {
  return useContext(PodDeleterContext);
}
