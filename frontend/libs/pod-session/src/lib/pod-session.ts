import {
  addStorageOrigin,
  consumeFreshConnect,
  credentialsCleared,
  enterPodMode,
  type FreshGrant,
  gatePodMode,
  isPodMode,
  leavePodMode,
  type OriginPurpose,
  parseOrigin,
  type PodGate,
  type PodModeRequests,
  readHostPodMode,
  reloadPodWindow,
  signInAgain as requestSignInAgain,
} from '@storyteller/pod-mode';
import { checkConfig, type ConfigCheck, type PodSessionConfig } from './config.js';
import { parseSignInInput, type SignInInput } from './issuer.js';
import {
  type FlagStore,
  type HintStore,
  localStorageLastService,
  localStorageNext,
  localStoragePending,
  localStorageProviderNotTold,
  localStorageSignedIn,
  type OriginStore,
  originOfHint,
  type PendingStore,
  type SignInHint,
} from './pending.js';
import { runSelfTest, type SelfTestResult } from './self-test.js';
import { type SignInGate, SignInNotInProgressError } from './sign-in-gate.js';
import type { BackgroundReader, OriginApproval, OriginApprovalAnswer, PodSessionErrorKind, PodSessionState, StorageUnknownReason } from './state.js';
import { createOriginGate, gateFetch, isInvalidInjectedResponse, type OriginAdmission, refusalOf } from './storage-origins.js';
import type { WipeOutcome } from './wipe.js';

/** What the session hands pod-auth when it builds one. */
export type AuthOptions = {
  /** pod-auth's transport for its own unauthenticated reads: the origin gate in explain-first mode. */
  fetch?: typeof fetch;
  /**
   * Called with the address pod-auth is about to open in the system browser; the browser opens
   * only after it resolves. It resolves at once for an address a native dialog of this attempt
   * named, and otherwise after the person has seen the provider's origin and clicked.
   */
  confirmOpen?: (url: string) => Promise<void>;
  /**
   * Asked before pod-auth may open the system browser. It returns only while the sign-in the
   * person approved in the app's dialog is in progress, and only once for that attempt; otherwise
   * it throws `SignInNotInProgressError` and the session ends (see `getFetch`).
   */
  authorizeSignIn?: SignInGate;
  /**
   * The sign-in attempt's own cancellation, for a pod-auth built for one attempt. The code driver
   * stops waiting for the browser (and stops listening for its callback) as soon as it aborts,
   * whatever signal pod-auth hands the driver: in a real webview pod-auth's own signal may not
   * reach the driver until the provider answers.
   */
  signal?: AbortSignal;
};

/** The part of `@jeswr/pod-auth`'s `PodAuth` this machine uses. */
export interface PodAuthPort {
  login(hint: { issuer: string } | { webId: string }, options: { signal: AbortSignal }): Promise<SignedInIdentity>;
  restore(): Promise<SignedInIdentity | null>;
  logout(): Promise<void>;
  dispose?(): void;
  /** The only fetch that may carry pod credentials. */
  fetch: typeof fetch;
  /**
   * The same credentials for reads nobody just asked for: where `fetch` would need the person
   * (and so would reach `authorizeSignIn`), it answers the pod's 401 instead. Required, so a
   * connected session always has a background fetch.
   */
  nonInteractiveFetch: typeof fetch;
  /**
   * Whether the folder above one of the account's own storages turns away a signed-in stranger
   * (`closed`): one request that carries the credentials there and nowhere else.
   */
  accessAboveStorage?(storage: string, options?: { signal?: AbortSignal | undefined }): Promise<'closed' | 'open' | 'none' | 'unknown'>;
  /** pod-auth's events; the session listens for `expired` (its stored sign-in is gone). */
  on?(event: 'expired', handler: () => void): () => void;
}

/** What pod-auth says about a signed-in account; only what the session reads. */
export interface SignedInIdentity {
  webId: string | null;
  /** How pod-auth found the storage its credentials are for (`source: 'none'`: it found none). */
  storageDiscovery?: { source: string; reason?: string; declaredBy?: string };
}

/** Never resolves; rejects when `signal` aborts. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** What the machine needs from the window and the shell, replaceable in tests. */
export interface PodModePort {
  /** This window was built in pod mode (latched). */
  isPodMode(): boolean;
  /**
   * Whether pod-auth may be built here. Read afresh from the shell's frozen answer on every
   * call; in production a meta policy or the page's own latch never satisfies it.
   */
  gate(): PodGate;
  /** An ordinary window the shell says may still hold pod credentials: only disconnecting. */
  finishing(): boolean;
  /** The issuer the shell recorded for this pod window, if any. */
  recordedIssuer(): string | null;
  /** The issuer of a connect approved in the shell's dialog in this process, if any. */
  freshIssuer(): string | null;
  /** Asks the shell to enter pod mode for `issuer` (native dialog). */
  requestEnter(issuer: string): Promise<'requested' | 'declined' | 'too-fast'>;
  /** Takes the shell's grant for the dialog the person accepted; rejects when it is spent or gone. */
  consumeFresh(): Promise<FreshGrant>;
  /** Asks the shell to rebuild the window, staying in the current mode. */
  requestReload(): Promise<void>;
  /** Asks the shell to leave pod mode (the wipe has already succeeded). */
  leave(): Promise<void>;
  /** Tells the shell a wipe succeeded in a window that is not in pod mode. */
  credentialsCleared(): Promise<void>;
  /**
   * Asks the shell to let this pod window sign in again at its recorded issuer (native dialog; the
   * window is rebuilt with a one-shot grant for that issuer when it is allowed). Absent where there
   * is no shell. Rejects with the shell's closed word when it turns the request away.
   */
  requestSignInAgain?: () => Promise<'requested' | 'declined' | 'too-fast'>;
  /**
   * How a request to an origin the policy does not list asks the shell to admit it. Absent where
   * there is no shell (a plain browser), in which case `getFetch()` is pod-auth's fetch as is.
   */
  admission?: OriginAdmission;
}

/**
 * What survives the window rebuilds between steps: where this flow was. Only a closed set of
 * words, never an origin, token or URL.
 */
export type MarkerValue =
  /** The stored data must be deleted before any connection to it opens; then carry on. */
  | 'wipe'
  /** A disconnect needs the stored data deleted before any connection to it opens. */
  | 'leave'
  | 'leave-revocation-failed'
  /** The disconnect finished; show the answer once. */
  | 'done'
  | 'done-revocation-failed';

export interface Marker {
  get(): MarkerValue | null;
  set(value: MarkerValue | null): void;
}

export interface PodSessionDeps {
  config: PodSessionConfig;
  /**
   * Builds a fresh pod-auth. Called only where credentials may be read or created.
   * `options.fetch` is pod-auth's transport for its own unauthenticated reads: the origin gate in
   * its explain-first mode. Absent where there is no shell (a plain browser). `options.confirmOpen`
   * holds the system browser until the person has seen the provider's origin and clicked.
   */
  createAuth(options?: AuthOptions): PodAuthPort;
  /** Deletes every locally stored pod credential. Rejects when it cannot; `deferred` is not done. */
  wipeStores(): Promise<WipeOutcome>;
  selfTest?: () => Promise<SelfTestResult>;
  podMode?: PodModePort;
  marker?: Marker;
  /** The hint typed and the origin approved while a sign-in waits for a window rebuild. */
  pending?: PendingStore;
  /** What the person typed for the last sign-in that succeeded, for "Sign in again". */
  signedIn?: HintStore;
  /** Another address typed in a pod window, until the ordinary window asks about it. */
  next?: HintStore;
  /** The service of the last sign-in that succeeded, kept after a disconnect until it is forgotten. */
  lastService?: OriginStore;
  /** That a sign-out did not reach the provider, kept across windows until a disconnect has said so. */
  providerNotTold?: FlagStore;
  /** Told of each sign-in attempt; the promise settles once it has ended and cleaned up (tests). */
  onSignIn?(attempt: Promise<void>): void;
}

export interface PodSession {
  getState(): PodSessionState;
  subscribe(listener: (state: PodSessionState) => void): () => void;
  /**
   * Settles any step left by a window rebuild, then self-test, then either signs in, when the
   * person has just accepted the app's dialog for it (the app's one-shot grant), or restores the
   * stored session. Idempotent. It resolves once a sign-in has started, not when it is finished.
   */
  start(): Promise<PodSessionState>;
  /**
   * Asks the app to enter pod mode for the typed issuer. The app confirms in its own dialog. In a
   * pod window where `canTryAnotherAddress()`, the window first leaves the address it is in pod mode
   * for, exactly as a disconnect does, and the ordinary window that follows asks about the new one.
   */
  connect(issuerInput: string): Promise<void>;
  /**
   * A pod window in which no sign-in has succeeded, with nothing in progress: the person may have
   * typed the wrong address, so they can type another one without disconnecting from anything.
   */
  canTryAnotherAddress(): boolean;
  /** The address this window last asked about or signed in with, or the one a pod window is for, to correct it. */
  triedAddress(): string | null;
  /** The service the person last signed in with (a bare origin), to offer it again after a disconnect. */
  lastService(): string | null;
  forgetLastService(): void;
  /** An ordinary window that may still hold pod credentials shows only the finish flow. */
  finishing(): boolean;
  /**
   * From `confirm-provider`: the person clicked "Sign in at <provider>", so the system browser
   * opens. Never called by anything but that click.
   */
  openBrowser(): void;
  /** Abandons a sign-in that is waiting for the browser, or for the click that opens it. */
  cancel(): void;
  /**
   * From `needs-approval`: asks the app to let this window contact the address pod-auth needs
   * (native dialog; the window reloads when it is allowed, and the sign-in or the restore runs
   * again). A sign-in calls this itself; a restore waits for the press of Allow. A decline ends in
   * `error('origin-declined')`.
   */
  approveOrigin(): Promise<void>;
  /** From an error that left the stored session alone (a declined address): tries the restore again. */
  retry(): Promise<void>;
  /**
   * Whether this pod window, with no usable session, can offer "Sign in again": it has a recorded
   * issuer and a shell to ask, and nothing else is in progress.
   */
  canSignInAgain(): boolean;
  /**
   * The click on "Sign in again": asks the app to confirm the window's recorded issuer in its own
   * dialog. When it is allowed the window is rebuilt and signs in, as after a connect. Nothing about the window's mode or the
   * addresses it may contact changes. Never called by anything but that click.
   */
  signInAgain(): Promise<void>;
  /**
   * Leaves pod mode from any state: revokes if it can, always wipes the local data, then asks
   * the app to leave. Revocation failing does not stop the wipe; a wipe that cannot finish is
   * reported and the window stays in pod mode.
   */
  leave(): Promise<void>;
  /**
   * The credentialed fetch, or null unless connected. In the desktop app a request to an origin
   * the window's policy does not list first asks the app to admit it (native dialog); a
   * refusal rejects the request with `StorageOriginRefused`.
   */
  getFetch(): typeof fetch | null;
  /**
   * `getFetch()` for background reads and writes (the gallery, the mirror): it never asks for the
   * person. It never starts a sign-in or opens the browser, so a request that would need a new
   * sign-in answers 401 instead. A request to an origin the window's policy does not list is
   * refused at once with `StorageOriginRefused` (`needs-approval`, or `declined` / `limit` when the
   * window may no longer ask about it) and never reaches the app's dialog: the session records it
   * as the connected state's `approval`, naming `reader`, and Settings offers to allow it
   * (`allowBlockedOrigin`). `authorizeSignIn` still applies. Null unless connected. The port's type
   * requires the non-interactive fetch; a port built without types that lacks it still gets null
   * here, never the interactive fetch in its place.
   */
  getBackgroundFetch(reader?: BackgroundReader): typeof fetch | null;
  /**
   * What the folder above the person's pod gives any signed-in account, for the check that only the
   * person can read a folder. `unknown` without a session.
   */
  accessAboveStorage(storage: string, options?: { signal?: AbortSignal | undefined }): Promise<'closed' | 'open' | 'none' | 'unknown'>;
  /**
   * The click on "Allow <origin>" in Settings, for the address a background read was refused
   * (the connected state's `approval`): asks the app through the same origin gate and limits as
   * every other request, and the app's dialog asks the person. When they allow it the app reloads
   * the window. Does nothing unless an approval is waiting and can still be asked about. Never
   * called by anything but that click.
   */
  allowBlockedOrigin(): Promise<void>;
  /** Whether this window is a pod window, as the app recorded it. */
  inPodMode(): boolean;
  /** Whether this build can sign in at all; Connect stays disabled unless this is `ok`. */
  configCheck(): ConfigCheck;
}

const MARKER_KEY = 'artcraft.podSession.marker';
/** How long a cancelled attempt, or a disconnect, waits for the provider to answer the logout before it disposes pod-auth and wipes. */
const REVOKE_BOUND_MS = 5_000;
/** How long the session waits before it tries again by itself to restore a sign-in it could not check. The last one repeats. */
const RESTORE_AGAIN_MS: readonly number[] = [15_000, 60_000, 5 * 60_000, 15 * 60_000];
const MARKER_VALUES: readonly MarkerValue[] = ['wipe', 'leave', 'leave-revocation-failed', 'done', 'done-revocation-failed'];

export function createPodSession(deps: PodSessionDeps): PodSession {
  const podMode = deps.podMode ?? realPodModePort();
  const marker = deps.marker ?? localStorageMarker();
  const selfTest = deps.selfTest ?? (() => runSelfTest());
  const pending = deps.pending ?? localStoragePending(undefined, deps.config.allowLoopbackHttp);
  const signedIn = deps.signedIn ?? localStorageSignedIn(undefined, deps.config.allowLoopbackHttp);
  const next = deps.next ?? localStorageNext(undefined, deps.config.allowLoopbackHttp);
  const lastService = deps.lastService ?? localStorageLastService(undefined, deps.config.allowLoopbackHttp);

  const providerNotTold = deps.providerNotTold ?? localStorageProviderNotTold();
  // Also held here, for a window whose page storage does not work.
  let notTold = providerNotTold.get();
  const setNotTold = (value: boolean): void => {
    notTold = value;
    providerNotTold.set(value);
  };

  let state: PodSessionState = { kind: 'disconnected' };
  const listeners = new Set<(state: PodSessionState) => void>();
  let auth: PodAuthPort | null = null;
  let abort: AbortController | null = null;
  /**
   * The one sign-in the person started and is still waiting for. It is the only thing that may
   * open the system browser, and it may do so once. An attempt that finished, failed or was
   * aborted is gone from here, so what it built can no longer authorise anything.
   */
  /** `cancelled`: the person's `cancel()` ended it (which already cleared the hint and owes the wipe). */
  /**
   * `authorized`: pod-auth asked to open the browser (once per attempt). `browserOpened`: the
   * system browser was released, so it was really asked to open (webview round 11, R11-3).
   * `signInAt`: where the app's own dialogs said the browser opens, from its grant.
   * `openedAt`: where the browser was opened.
   * `ended`: settles after the clean-up.
   */
  type Attempt = { signInAt: readonly string[]; controller: AbortController; authorized: boolean; browserOpened: boolean; openedAt?: string; cancelled?: boolean; ended?: Promise<void> };
  let attempt: Attempt | null = null;
  /** What the person typed for the latest question or attempt of this window. */
  let tried: string | null = null;
  let started: Promise<PodSessionState> | null = null;
  /** `start` has settled: a `disconnected` state is the answer, not the state before the restore. */
  let settled = false;
  let leaving: Promise<void> | null = null;
  const originGate = podMode.admission ? createOriginGate(podMode.admission, deps.config.allowLoopbackHttp) : null;
  let gated: { source: typeof fetch; fetch: typeof fetch } | null = null;
  // One gated background fetch per reader, so a refusal names the reader it came from.
  const gatedBackground = new Map<BackgroundReader | '', { source: typeof fetch; fetch: typeof fetch }>();
  // pod-auth's own reads: an unlisted origin is refused at once so the page can explain first.
  const authFetch: typeof fetch | undefined = originGate ? gateFetch((input, init) => globalThis.fetch(input, init), originGate, { prompt: false }) : undefined;
  /**
   * A read of pod-auth's failed in a way that passes (no answer, a server error, too many requests)
   * since the last restore began. pod-auth answers a restore with a bare "no session" then, and keeps
   * the stored sign-in: this is what tells that apart from having none.
   */
  let providerTrouble = false;
  const watchedFetch = (inner: typeof fetch): typeof fetch => async (input, init) => {
    try {
      const response = await inner(input, init);
      if (response.status >= 500 || response.status === 429) providerTrouble = true;
      return response;
    } catch (error) {
      if (refusalOf(error) === null) providerTrouble = true;
      throw error;
    }
  };
  let restoreAgainTimer: ReturnType<typeof setTimeout> | null = null;
  let restoreAgainTries = 0;
  let restoring: Promise<void> | null = null;
  let signingFor: { hint: SignInHint; issuer: string } | null = null;
  let confirming: { resolve: () => void; reject: (reason: unknown) => void } | null = null;

  /**
   * Holds the system browser until the person has agreed to the provider's origin: already, when a
   * native dialog of this attempt named it as where the browser opens, or by a click on the page.
   * Only for the attempt in progress, and once: a pod-auth left over from another never gets here.
   */
  const confirmOpen = (owner: Attempt | null, url: string): Promise<void> => {
    let provider: string | null = null;
    try {
      provider = parseOrigin(new URL(url).origin, deps.config.allowLoopbackHttp);
    } catch {
      provider = null;
    }
    if (provider === null || signingFor === null) return Promise.reject(new Error('not an origin'));
    if (owner === null || attempt !== owner || owner.browserOpened) return Promise.reject(new SignInNotInProgressError());
    const signal = owner.controller.signal;
    const shown = provider;
    const typed = signingFor.hint;
    owner.openedAt = shown;
    if (!signal.aborted && owner.signInAt.includes(shown)) {
      owner.browserOpened = true;
      set({ kind: 'signing-in', issuer: signingFor.issuer, provider: shown });
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
      const entry = { resolve, reject };
      confirming = entry;
      signal.addEventListener(
        'abort',
        () => {
          if (confirming === entry) confirming = null;
          reject(signal.reason ?? new Error('aborted'));
        },
        { once: true },
      );
      set({ kind: 'confirm-provider', provider: shown, ...(typed.kind === 'webid' ? { webId: typed.webId } : {}) });
    });
  };
  /**
   * A pod-auth that may open the browser only for `owner`, the attempt it is built for. One built
   * with `null` (a restore, a revoke) never may, and neither may the one a finished attempt left
   * behind to serve reads: a read whose token cannot be renewed ends the session instead.
   */
  const buildAuth = (owner: Attempt | null): PodAuthPort => {
    let built: PodAuthPort | null = null;
    built = deps.createAuth({
      ...(authFetch ? { fetch: watchedFetch(authFetch) } : {}),
      ...(owner !== null ? { signal: owner.controller.signal } : {}),
      confirmOpen: (url) => confirmOpen(owner, url),
      authorizeSignIn: () => {
        if (owner !== null && attempt === owner && !owner.controller.signal.aborted && !owner.authorized) {
          owner.authorized = true;
          return;
        }
        // Nothing the person is waiting for asked for this: a background read, or a second ask.
        // Only the pod-auth that serves the connected session can end it; one released earlier
        // cannot reach here today (its lifetime signal aborts first), and this keeps it so.
        if (state.kind === 'connected' && built !== null && auth === built) sessionEnded();
        throw new SignInNotInProgressError();
      },
    });
    // A background read through `nonInteractiveFetch` never reaches `authorizeSignIn`: when the
    // stored sign-in is gone (a refused refresh), pod-auth says so here instead, and the session
    // ends the same way.
    built.on?.('expired', () => {
      if (state.kind === 'connected' && built !== null && auth === built) sessionEnded();
    });
    return built;
  };

  const set = (next: PodSessionState): void => {
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // a faulty subscriber must not break the machine
      }
    }
  };
  const fail = (error: PodSessionErrorKind): void => {
    // Whatever was going on ends here, so no later window goes on to another address by itself.
    next.set(null);
    set({ kind: 'error', error });
  };
  const releaseAuth = (): void => {
    const current = auth;
    auth = null;
    try {
      current?.dispose?.();
    } catch {
      // nothing more to do
    }
  };

  /**
   * The connected session can no longer renew its token without the person: nothing may use its
   * fetch, so the mirror pauses and the gallery offers to sign in again. pod-auth has usually
   * removed the stored session already (a refused refresh deletes it), so a restore cannot bring it
   * back: the way back is `signInAgain`, which starts only from the person's click.
   */
  function sessionEnded(): void {
    releaseAuth();
    fail('session-ended');
  }

  /** Why pod-auth may not be built in this window, or null when it may. */
  function gate(): PodSessionErrorKind | null {
    const config = checkConfig(deps.config);
    if (config === 'not-configured') return 'not-configured';
    if (config === 'invalid') return 'invalid-config';
    const shell = podMode.gate();
    if (shell === 'policy-not-applied') return 'policy-not-applied';
    return shell === 'ok' ? null : 'window-not-clean';
  }

  /**
   * Revoke at the provider and purge pod-auth's stored sessions. True when that worked. A logout
   * that has not answered in time counts as failed: pod-auth is disposed and the wipe goes ahead,
   * so removing the stored sign-in never waits on a provider. A failure is remembered: the stored
   * sign-in is purged all the same, so a later call finds nothing to revoke and would succeed.
   */
  async function revoke(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (auth === null) {
        // An ordinary window, or a build with no client yet, has never held a session.
        if (!podMode.isPodMode() || checkConfig(deps.config) === 'not-configured') return true;
        if (gate() !== null) return false;
        auth = buildAuth(null);
      }
      const logout = auth.logout();
      logout.catch(() => undefined);
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('revocation did not answer')), REVOKE_BOUND_MS);
      });
      await Promise.race([logout, late]);
      return true;
    } catch {
      setNotTold(true);
      return false;
    } finally {
      clearTimeout(timer);
      releaseAuth();
    }
  }

  /**
   * After any failure once credentials may exist: revoke and wipe, both best effort. A delete
   * that is only queued, or one that failed, is remembered, so the next window deletes before
   * anything opens the stores.
   */
  async function scrub(owner: Attempt): Promise<void> {
    const revoked = await revoke();
    let wiped = false;
    try {
      wiped = (await deps.wipeStores()) === 'wiped';
    } catch {
      wiped = false;
    }
    if (!wiped) marker.set(revoked ? 'wipe' : 'leave-revocation-failed');
    // The wipe `cancel()` marked as owed is done: nothing is left for the next window to delete.
    else if (owner.cancelled && marker.get() === 'wipe') marker.set(null);
  }

  /**
   * The service to offer again after a disconnect. A WebID, or a pod's own host under its service's,
   * would name the person, so for those it is the place where they signed in.
   */
  function serviceOf(hint: SignInHint, openedAt: string | undefined): string | null {
    const typed = originOfHint(hint, deps.config.allowLoopbackHttp);
    if (hint.kind === 'webid') return openedAt ?? null;
    return typed !== null && openedAt !== undefined && new URL(typed).host.endsWith(`.${new URL(openedAt).host}`) ? openedAt : typed;
  }

  /** The pod-auth login hint for what the person typed. */
  const loginHint = (hint: SignInHint) => (hint.kind === 'webid' ? { webId: hint.webId } : { issuer: hint.issuer });

  async function signIn(hint: SignInHint, origin: string, signInAt: readonly string[]): Promise<void> {
    const blocked = gate();
    if (blocked !== null) return fail(blocked);
    const controller = new AbortController();
    abort = controller;
    const mine: Attempt = { signInAt, controller, authorized: false, browserOpened: false };
    attempt = mine;
    tried = hint.kind === 'webid' ? hint.webId : hint.issuer;
    signingFor = { hint, issuer: origin };
    set({ kind: 'signing-in', issuer: origin });
    try {
      // A fresh sign-in starts from empty stores: anything already there was not written by
      // this window's own sign-in. A delete that is only queued is not empty.
      if ((await deps.wipeStores()) !== 'wiped') return fail('wipe-failed');
      if (controller.signal.aborted) {
        // Cancelled during the wipe before the login: nothing was stored since, so none is owed.
        if (mine.cancelled && marker.get() === 'wipe') marker.set(null);
        return settleCancelled(mine);
      }
      const created = buildAuth(mine);
      auth = created;
      const login = created.login(loginHint(hint), { signal: controller.signal });
      // A cancel settles the wait at once: pod-auth may not see its signal until the provider
      // answers (it waits on the browser), so the session does not wait for it. What the login
      // does later (a late callback) is dropped: the scrub below logs out and disposes this
      // pod-auth, and nothing reads its result.
      login.catch(() => undefined);
      const identity = await Promise.race([login, untilAborted(controller.signal)]);
      if (controller.signal.aborted) {
        await scrub(mine);
        return settleCancelled(mine);
      }
      if (identity.webId === null) {
        await scrub(mine);
        pending.set(null);
        return fail('sign-in-failed');
      }
      pending.set(null);
      signedIn.set(hint);
      lastService.set(serviceOf(hint, mine.openedAt));
      set(connectedAs(identity.webId, identity));
    } catch (error) {
      // Tokens may already be stored when the failure came after the exchange.
      await scrub(mine);
      if (controller.signal.aborted) return settleCancelled(mine);
      settleFailure(error, 'sign-in', hint);
    } finally {
      if (abort === controller) abort = null;
      // Only this attempt's own: a later attempt's confirmation and provider are left to it.
      if (attempt === mine) {
        attempt = null;
        confirming = null;
        signingFor = null;
      }
    }
  }

  /**
   * A background read the origin gate refused: recorded on the connected state so Settings can
   * offer to allow the address and the reader can say why it stopped. One address at a time; a
   * different one replaces it only after the person declined the first.
   */
  function noteBlocked(error: unknown, reader: BackgroundReader | undefined): void {
    const refusal = refusalOf(error);
    if (!refusal?.origin || state.kind !== 'connected') return;
    // Only an address the person could be asked about, or no longer may be: not a malformed one.
    if (refusal.reason !== 'needs-approval' && refusal.reason !== 'declined' && refusal.reason !== 'limit') return;
    const initial: OriginApprovalAnswer | undefined = refusal.reason === 'needs-approval' ? undefined : refusal.reason;
    const current = state.approval;
    const readers = reader ? [reader] : [];
    if (!current || (current.origin !== refusal.origin && current.answer === 'declined' && refusal.reason === 'needs-approval')) {
      set({ ...state, approval: { origin: refusal.origin, readers, ...(initial ? { answer: initial } : {}) } });
      return;
    }
    if (current.origin !== refusal.origin) return;
    // A later refusal can be final where the first was not (the interactive fetch was declined, or
    // the limit was reached): Settings must not keep offering Allow with the older wording.
    const settled: OriginApprovalAnswer | undefined = current.answer;
    const answer = initial && settled !== 'declined' && settled !== 'limit' ? initial : settled;
    const addReader = !!reader && !current.readers.includes(reader);
    if (answer === current.answer && !addReader) return;
    set({ ...state, approval: { ...current, readers: addReader ? [...current.readers, reader] : current.readers, ...(answer ? { answer } : {}) } });
  }

  /**
   * A background read got through to an address: if that is the one an approval waits on, the
   * address is allowed after all, and no reader is still refused for it. Dropping the approval
   * keeps a later, unrelated pause from being explained by it.
   */
  function noteReached(input: Parameters<typeof fetch>[0], reader: BackgroundReader | undefined): void {
    if (state.kind !== 'connected' || !state.approval || !reader || !state.approval.readers.includes(reader)) return;
    if (state.approval.answer === 'asking') return;
    let origin: string;
    try {
      origin = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).origin;
    } catch {
      return;
    }
    if (origin !== state.approval.origin) return;
    const { approval: _reached, ...rest } = state;
    set(rest);
  }

  /** Updates the waiting approval, if the session and the address are still the ones it was for. */
  function setApproval(webId: string, origin: string, update: (current: OriginApproval) => OriginApproval): void {
    if (state.kind !== 'connected' || state.webId !== webId || state.approval?.origin !== origin) return;
    set({ ...state, approval: update(state.approval) });
  }

  /**
   * A failure that may be the origin gate speaking: an address that is not allowed yet is
   * `needs-approval` (for a sign-in the person is waiting for, the app's dialog opens at once and
   * what they typed is kept for the window after the reload; a restore, which nobody asked for,
   * waits for a press of Allow), a final refusal is reported as such, and a
   * document pod-auth could not accept is a plain failure. Anything else is classified as before.
   */
  function settleFailure(error: unknown, phase: 'sign-in' | 'restore', hint?: SignInHint): void {
    const refusal = refusalOf(error);
    if (refusal?.reason === 'needs-approval') {
      const purpose = purposeOf(refusal.origin, phase, hint);
      if (phase === 'sign-in' && hint) pending.set({ hint, origin: refusal.origin, purpose });
      set({ kind: 'needs-approval', origin: refusal.origin, phase, purpose, ...(hint?.kind === 'webid' ? { webId: hint.webId } : {}) });
      if (phase === 'sign-in') void session.approveOrigin();
      return;
    }
    if (phase === 'sign-in') pending.set(null);
    if (refusal) return fail(refusal.reason === 'limit' ? 'origin-limit' : refusal.reason === 'declined' ? 'origin-declined' : phase === 'restore' ? 'restore-failed' : 'sign-in-failed');
    if (isInvalidInjectedResponse(error)) return fail('invalid-response');
    fail(phase === 'restore' ? 'restore-failed' : classify(error));
  }

  /**
   * What the page tells the app an address is for. It is the page's best reading of which read
   * pod-auth was making (the app cannot check it, and says so): a stored session needs a pod;
   * ArtCraft's own identity document has its own host; with a typed WebID, any other address is
   * the provider the profile named; with a typed provider, it is where the profile is.
   */
  function purposeOf(origin: string, phase: 'sign-in' | 'restore', hint?: SignInHint): OriginPurpose {
    if (phase === 'restore') return 'storage';
    let clientOrigin: string | null = null;
    try {
      clientOrigin = new URL(deps.config.clientId).origin;
    } catch {
      clientOrigin = null;
    }
    if (origin === clientOrigin) return 'app-identity';
    if (hint?.kind === 'webid' && origin !== originOfHint(hint, deps.config.allowLoopbackHttp)) return 'sign-in';
    return 'profile';
  }

  function restore(): Promise<void> {
    restoring ??= restoreOnce().finally(() => {
      restoring = null;
    });
    return restoring;
  }

  async function restoreOnce(): Promise<void> {
    stopRestoringAgain();
    const blocked = gate();
    if (blocked !== null) return fail(blocked);
    const before = state;
    let created: PodAuthPort | null = null;
    // A leave, or a press of "Sign in again", took over while the provider was answering.
    const superseded = () => state !== before || auth !== created;
    let ended = false;
    providerTrouble = false;
    try {
      created = buildAuth(null);
      auth = created;
      created.on?.('expired', () => {
        ended = true;
      });
      const identity = await created.restore();
      if (superseded()) return dropAuth(created);
      if (identity?.webId) {
        restoreAgainTries = 0;
        return set(connectedAs(identity.webId, identity));
      }
      releaseAuth();
      if (identity === null && providerTrouble && !ended) return restoreAgainLater();
      // The person had signed in here, so the provider or its server ended that while ArtCraft was
      // closed, or this computer lost it: said as such, not as a pod that was never connected.
      if (ended || signedIn.get() !== null) return fail('session-ended');
      // Nothing to restore: a new state object, so a view that offers "Sign in again" re-renders.
      set({ kind: 'disconnected' });
    } catch (error) {
      if (created && superseded()) return dropAuth(created);
      // A refusal is never a reason to drop the stored session: nothing is wiped, so approving
      // the address (or declining) leaves the sign-in data as it was.
      releaseAuth();
      if (providerTrouble && refusalOf(error) === null && !isInvalidInjectedResponse(error)) return restoreAgainLater();
      settleFailure(error, 'restore');
    }
  }

  function dropAuth(created: PodAuthPort): void {
    // A leave is signing out with this very pod-auth and releases it itself: disposed now, the
    // provider would never be told.
    if (auth === created && leaving === null) releaseAuth();
  }

  /** The stored sign-in could not be checked because the provider or the network failed: says so, and tries again by itself. */
  function restoreAgainLater(): void {
    fail('restore-failed');
    scheduleRestore();
  }

  function scheduleRestore(): void {
    stopRestoringAgain();
    const wait = RESTORE_AGAIN_MS[Math.min(restoreAgainTries, RESTORE_AGAIN_MS.length - 1)] ?? 0;
    restoreAgainTries++;
    restoreAgainTimer = setTimeout(restoreAgain, wait);
    globalThis.addEventListener?.('online', restoreAgain);
  }

  function restoreAgain(): void {
    stopRestoringAgain();
    // An attempt that has not answered yet: asked again later rather than given up.
    if (restoring) return scheduleRestore();
    // Also from what a "Sign in again" that did not happen left behind: the stored sign-in is still there.
    if (state.kind === 'error' && SIGN_IN_AGAIN_FROM.has(state.error) && podMode.isPodMode()) void restore();
  }

  function stopRestoringAgain(): void {
    if (restoreAgainTimer) clearTimeout(restoreAgainTimer);
    restoreAgainTimer = null;
    globalThis.removeEventListener?.('online', restoreAgain);
  }

  /**
   * The end of an aborted attempt. `cancel()` already showed the answer; an abort by `leave()`
   * shows its own steps, so the state is set only when nothing else has taken over since.
   */
  function settleCancelled(owner: Attempt): void {
    // `cancel()` cleared the hint already, and "Sign in again" may have stored a new one since:
    // that one is not this attempt's to clear. An abort by `leave()` cleared it too; anything else
    // that aborts clears it here.
    if (!owner.cancelled) pending.set(null);
    releaseAuth();
    if (state.kind === 'signing-in' || state.kind === 'confirm-provider') set({ kind: 'disconnected', outcome: 'cancelled', ...(owner.browserOpened ? { browserOpened: true as const } : {}) });
  }

  /** The answer that the provider could not be told; once shown, there is nothing left to remember. */
  function saySignedOutLocally(): void {
    setNotTold(false);
    set({ kind: 'signed-out-locally' });
  }

  /** The final step of a disconnect, after the stored data is gone. */
  async function finishLeave(signedOut: boolean): Promise<void> {
    if (!signedOut) setNotTold(true);
    const revoked = !notTold;
    marker.set(revoked ? 'done' : 'done-revocation-failed');
    tried = null;
    try {
      if (podMode.isPodMode()) await podMode.leave();
      else if (podMode.finishing()) await podMode.credentialsCleared();
    } catch {
      marker.set(null);
      return fail('request-failed');
    }
    // Normally the window is rebuilt here and the marker shows the answer; without a rebuild
    // (a plain browser) this shows it directly.
    marker.set(null);
    if (revoked) set({ kind: 'disconnected', outcome: 'disconnected' });
    else if (next.get() === null) saySignedOutLocally();
    // On the way to another address the next window asks about that instead of saying this.
    else set({ kind: 'signed-out-locally' });
  }

  /** Delete first, in a window where nothing holds the stored data open. True when it is gone. */
  async function wipeNow(): Promise<boolean> {
    try {
      return (await deps.wipeStores()) === 'wiped';
    } catch {
      return false;
    }
  }

  async function settleLeaveMarker(value: 'leave' | 'leave-revocation-failed'): Promise<void> {
    signedIn.set(null);
    set({ kind: 'leaving', step: 'clearing' });
    // The marker stays until the delete is confirmed: a quit in between leaves it for the next start.
    if (!(await wipeNow())) return fail('wipe-failed');
    marker.set(null);
    await finishLeave(value === 'leave');
  }

  /** `then`: the address to ask about once the window is an ordinary one again. */
  async function runLeave(then: SignInHint | null = null): Promise<void> {
    stopRestoringAgain();
    restoreAgainTries = 0;
    pending.set(null);
    signedIn.set(null);
    next.set(then);
    const running = attempt;
    abort?.abort();
    set({ kind: 'leaving', step: 'revoking' });
    // A sign-in that is still ending cleans up after itself first (each of its steps is bounded):
    // two clean-ups at once would queue behind each other, and the later one's mark would win.
    await running?.ended;
    // A failed or cancelled sign-in has already signed out, and its delete is queued behind a
    // connection of this window. A second delete of the same data would never answer, and opening
    // the data to sign out again would wait behind the first: only a rebuilt window can finish.
    const owed = marker.get();
    const queued = owed === 'wipe' || owed === 'leave' || owed === 'leave-revocation-failed';
    const signedOut = queued && auth === null ? true : await revoke();
    const revoked = signedOut && owed !== 'leave-revocation-failed' && !notTold;
    set({ kind: 'leaving', step: 'clearing' });
    let outcome: WipeOutcome;
    try {
      outcome = queued ? 'deferred' : await deps.wipeStores();
    } catch {
      return fail('wipe-failed');
    }
    if (outcome === 'deferred') {
      // A connection from this window still holds the data open, so the delete is only queued.
      // Rebuild the window (closing the connection) and finish there, before anything reopens it.
      marker.set(revoked ? 'leave' : 'leave-revocation-failed');
      set({ kind: 'leaving', step: 'reloading' });
      try {
        await podMode.requestReload();
      } catch {
        // A wipe that was owed before still is.
        marker.set(queued ? owed : null);
        fail('request-failed');
      }
      return;
    }
    await finishLeave(revoked);
  }

  /** Asks the app, in its own dialog, to enter pod mode for an address. */
  async function askToEnter(typed: SignInInput): Promise<void> {
    // For a WebID the app is asked about the profile's own origin: the window must be able to
    // reach it before pod-auth can read the profile and find the provider.
    pending.set({ hint: hintOf(typed) });
    tried = typed.kind === 'webid' ? typed.webId : typed.issuer;
    set({ kind: 'connecting', issuer: typed.origin });
    try {
      const answer = await podMode.requestEnter(typed.origin);
      if (answer === 'declined') {
        pending.set(null);
        set({ kind: 'disconnected', outcome: 'declined' });
      } else if (answer === 'too-fast') {
        pending.set(null);
        fail('approval-too-fast');
      }
      // 'requested': the app rebuilds this window, and the new one signs in.
    } catch (error) {
      pending.set(null);
      // The app turns the request away without a dialog for an address the person declined too
      // often in this run, and once its dialogs for this run are used up: neither is a
      // failure a retry fixes, so neither says "try again".
      const word = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
      if (word === 'busy' || word === 'cooling_down') return fail('approval-wait');
      if (word === 'refused_origin') return fail('connect-declined-earlier');
      if (word === 'too_many_prompts') return fail('connect-limit');
      fail('request-failed');
    }
  }

  /** "Sign in again" at the window's own address, the way `typed` says or the way the person did last time. */
  async function askToSignInAgain(typed?: SignInHint): Promise<void> {
    const request = podMode.requestSignInAgain;
    const recorded = podMode.recordedIssuer();
    if (!session.canSignInAgain() || !request || recorded === null) return;
    // Ask pod-auth the way the person did last time, if that was for this window's own address;
    // otherwise the address the window is in pod mode for. Either way the hint's origin is the
    // recorded issuer, the only one the shell's grant can be for.
    const remembered = typed ?? signedIn.get();
    const hint: SignInHint =
      remembered !== null && originOfHint(remembered, deps.config.allowLoopbackHttp) === recorded ? remembered : { kind: 'issuer', issuer: recorded };
    // A stored sign-in that only could not be checked is still there when this one does not happen.
    const stillStored = state.kind === 'error' && restoreAgainTries > 0;
    pending.set({ hint });
    set({ kind: 'connecting', issuer: recorded });
    let answer: Awaited<ReturnType<typeof request>>;
    try {
      answer = await request();
    } catch (error) {
      pending.set(null);
      // A disconnect, or an automatic attempt, has taken over since.
      if (state.kind !== 'connecting') return;
      if (stillStored) scheduleRestore();
      const word = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
      if (word === 'busy' || word === 'cooling_down') return fail('sign-in-again-wait');
      if (word === 'too_many_prompts') return fail('sign-in-again-limit');
      return fail('request-failed');
    }
    if (answer !== 'requested') pending.set(null);
    if (state.kind !== 'connecting') return;
    if (answer === 'declined') {
      if (stillStored) return restoreAgainLater();
      set({ kind: 'disconnected', outcome: 'declined' });
    } else if (answer === 'too-fast') {
      if (stillStored) scheduleRestore();
      fail('approval-too-fast');
    }
    // 'requested': the app rebuilds this window, which signs in from the hint.
  }

  /** Leaves pod mode, once at a time. */
  function leaveThen(then: SignInHint | null): Promise<void> {
    leaving ??= runLeave(then).finally(() => {
      leaving = null;
    });
    return leaving;
  }

  const session: PodSession = {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    start() {
      started ??= (async () => {
        const markerPending = marker.get();
        const inPod = podMode.isPodMode();
        if (inPod && (markerPending === 'leave' || markerPending === 'leave-revocation-failed')) {
          await settleLeaveMarker(markerPending);
          return state;
        }
        if (inPod && markerPending === 'wipe') {
          set({ kind: 'leaving', step: 'clearing' });
          if (!(await wipeNow())) {
            fail('wipe-failed');
            return state;
          }
          marker.set(null);
          set({ kind: 'disconnected' });
        } else if (!inPod && podMode.finishing()) {
          // Credentials may still be in web storage and the window loaded no analytics. The
          // only thing to do is delete them; nothing here opens pod-auth.
          marker.set(null);
          signedIn.set(null);
          set({ kind: 'leaving', step: 'clearing' });
          if (await wipeNow()) await finishLeave(markerPending !== 'leave-revocation-failed' && markerPending !== 'done-revocation-failed');
          else fail('wipe-failed');
          return state;
        } else if (markerPending !== 'done' && markerPending !== 'done-revocation-failed') {
          marker.set(null);
        }
        const result = await selfTest().catch((): SelfTestResult => ({ ok: false, reason: 'key-not-persistable' }));
        if (!result.ok) {
          set({ kind: 'unsupported', reason: result.reason });
          return state;
        }
        const goOn = next.get();
        next.set(null);
        if (!inPod && goOn !== null && (markerPending === 'done' || markerPending === 'done-revocation-failed')) {
          // Not a disconnect: the person typed another address, and this window asks about it.
          marker.set(null);
          const origin = originOfHint(goOn, deps.config.allowLoopbackHttp);
          if (origin !== null) void askToEnter({ ...goOn, origin });
          return state;
        }
        if (markerPending === 'done') {
          marker.set(null);
          set({ kind: 'disconnected', outcome: 'disconnected' });
        } else if (markerPending === 'done-revocation-failed') {
          marker.set(null);
          // A pod window goes on to restore a session, so this answer would not stay on screen there.
          if (inPod) set({ kind: 'signed-out-locally' });
          else saySignedOutLocally();
        }
        if (!inPod) return state;
        // Accepting the app's dialog is what lets a sign-in start here, so it takes three things:
        // the app's word that a dialog was accepted in this process (never a record loaded from
        // disk), the page's own hint for exactly the address that dialog named, and the grant
        // itself, which the app gives out once. Any one missing (a restart, a stray reload, an
        // approval for something else) and the window only restores its session.
        const fresh = podMode.freshIssuer();
        const waiting = pending.get();
        const recorded = podMode.recordedIssuer();
        // The entered issuer, or the address the person then allowed. It must be one the window's
        // policy lists.
        const target = waiting === null ? null : (waiting.origin ?? originOfHint(waiting.hint, deps.config.allowLoopbackHttp));
        const listed = fresh !== null && (fresh === recorded || (podMode.admission?.known().includes(fresh) ?? false));
        // Spent now, whatever happens next: a reload during the sign-in must not find it.
        if (waiting !== null) pending.set(null);
        if (fresh !== null && recorded !== null && target === fresh && listed && waiting !== null && gate() === null) {
          const grant = await podMode.consumeFresh().catch(() => null);
          if (grant?.origin === fresh) {
            const done = signIn(waiting.hint, recorded, grant.signInAt);
            // `signIn` has set its attempt by now, unless it could not begin.
            if (attempt) attempt.ended = done;
            deps.onSignIn?.(done);
            return state;
          }
        }
        if (state.kind !== 'error') await restore();
        return state;
      })().finally(() => {
        const offeredBefore = session.canSignInAgain();
        settled = true;
        // The last state of the start was announced while `settled` was still false, so a view that
        // read `canSignInAgain()` then saw false. When the answer is now different, announce the
        // state again (a new object) so such a view reads it again.
        if (!offeredBefore && session.canSignInAgain()) set({ ...state });
      });
      return started;
    },

    async connect(input) {
      await session.start();
      const k = state.kind;
      if (k !== 'disconnected' && k !== 'error' && k !== 'signed-out-locally') return;
      const inPod = podMode.isPodMode();
      if (inPod ? !session.canTryAnotherAddress() : podMode.finishing()) return;
      const config = checkConfig(deps.config);
      if (config !== 'ok') return fail(config === 'invalid' ? 'invalid-config' : 'not-configured');
      const typed = parseSignInInput(input, deps.config.allowLoopbackHttp);
      if (typed === null) return fail('invalid-issuer');
      if (inPod) {
        // The same address again needs no new window; another one, or one whose addresses the person
        // did not allow, starts over from an ordinary window.
        if (typed.origin === podMode.recordedIssuer() && session.canSignInAgain()) return askToSignInAgain(hintOf(typed));
        return leaveThen(hintOf(typed));
      }
      return askToEnter(typed);
    },

    canTryAnotherAddress() {
      if (!settled || !podMode.isPodMode() || signedIn.get() !== null) return false;
      return state.kind === 'disconnected' || (state.kind === 'error' && ANOTHER_ADDRESS_FROM.has(state.error));
    },

    triedAddress: () => tried ?? (podMode.isPodMode() ? podMode.recordedIssuer() : null),

    lastService: () => lastService.get(),

    forgetLastService() {
      lastService.set(null);
      set({ ...state });
    },

    async approveOrigin() {
      if (state.kind !== 'needs-approval' || !podMode.admission) return;
      if (state.wait === 'asking') return;
      const { wait: _answered, ...waiting } = state;
      const { origin, phase, purpose } = waiting;
      set({ ...waiting, wait: 'asking' });
      let answer: Awaited<ReturnType<OriginAdmission['request']>>;
      // A disconnect pressed meanwhile owns the state (and has forgotten the hint).
      const superseded = () => session.getState().kind !== 'needs-approval';
      try {
        answer = await podMode.admission.request(origin, purpose);
      } catch (error) {
        if (superseded()) return;
        const word = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
        // The app is showing another dialog or still waiting after a refusal: nothing changed, so
        // the person can press Allow again in a moment and what they typed is kept.
        if (word === 'busy' || word === 'cooling_down') return set({ ...waiting, wait: 'busy' });
        pending.set(null);
        if (word === 'refused_origin') return fail('origin-declined');
        if (word === 'too_many_prompts' || word === 'too_many_origins') return fail('origin-limit');
        return fail('request-failed');
      }
      if (superseded()) return;
      if (answer === 'declined') {
        pending.set(null);
        return fail('origin-declined');
      }
      // Allow came back too fast to be a considered answer: nothing changed, ask again.
      if (answer === 'too-fast') return set({ ...waiting, wait: 'too-fast' });
      // 'requested': the app rebuilds this window and the new one picks up from the pending hint.
      // A window that is still here already had the address listed, so there is nothing to wait for.
      if (phase === 'restore') await restore();
      else {
        pending.set(null);
        fail('request-failed');
      }
    },

    async retry() {
      if (state.kind !== 'error' || !podMode.isPodMode()) return;
      if (state.error !== 'origin-declined' && state.error !== 'restore-failed') return;
      // The session is trying again by itself at this moment: the press waits for that answer.
      if (restoring) return restoring;
      set({ kind: 'disconnected' });
      await restore();
    },

    canSignInAgain() {
      if (!settled || !podMode.isPodMode() || !podMode.requestSignInAgain) return false;
      if (podMode.recordedIssuer() === null || gate() !== null) return false;
      return state.kind === 'disconnected' || (state.kind === 'error' && SIGN_IN_AGAIN_FROM.has(state.error));
    },

    signInAgain: () => askToSignInAgain(),

    finishing: () => podMode.finishing(),

    openBrowser() {
      if (state.kind !== 'confirm-provider' || confirming === null || signingFor === null) return;
      const open = confirming;
      confirming = null;
      set({ kind: 'signing-in', issuer: signingFor.issuer, provider: state.provider });
      // From here the system browser is asked to open the provider's page.
      if (attempt) attempt.browserOpened = true;
      open.resolve();
    },

    cancel() {
      if (state.kind === 'signing-in' || state.kind === 'confirm-provider') {
        // The answer shows at once; the attempt then logs out and wipes the stores behind it. The
        // wipe is marked as owed first, so a quit or a rebuilt window before it finishes deletes the
        // stores before anything opens them; the attempt clears the mark once its wipe is done.
        const current = attempt;
        const browserOpened = current?.browserOpened === true;
        if (current) {
          current.cancelled = true;
          if (marker.get() === null) marker.set('wipe');
        }
        pending.set(null);
        set({ kind: 'disconnected', outcome: 'cancelled', ...(browserOpened ? { browserOpened: true as const } : {}) });
        abort?.abort();
      }
    },

    leave: () => leaveThen(null),

    getFetch() {
      if (state.kind !== 'connected' || !auth) return null;
      if (!originGate) return auth.fetch;
      if (gated?.source !== auth.fetch) gated = { source: auth.fetch, fetch: gateFetch(auth.fetch, originGate) };
      return gated.fetch;
    },

    accessAboveStorage: async (storage, options) =>
      (state.kind === 'connected' ? await auth?.accessAboveStorage?.(storage, options) : undefined) ?? 'unknown',
    getBackgroundFetch(reader) {
      if (state.kind !== 'connected' || !auth) return null;
      // The type requires it; an untyped port without it still fails closed rather than falling
      // back to the interactive fetch, which could reach a new sign-in.
      const source = auth.nonInteractiveFetch;
      if (!source) return null;
      if (!originGate) return source;
      const key = reader ?? '';
      let entry = gatedBackground.get(key);
      if (entry?.source !== source) {
        // Never the prompting gate: a read nobody pressed anything for must not open a dialog.
        const gated = gateFetch(source, originGate, { prompt: false });
        const fetchFor: typeof fetch = async (input, init) => {
          try {
            const response = await gated(input, init);
            noteReached(input, reader);
            return response;
          } catch (error) {
            noteBlocked(error, reader);
            throw error;
          }
        };
        entry = { source, fetch: fetchFor };
        gatedBackground.set(key, entry);
      }
      return entry.fetch;
    },

    async allowBlockedOrigin() {
      if (state.kind !== 'connected' || !state.approval || !originGate) return;
      const waiting = state.approval;
      if (waiting.answer === 'asking' || waiting.answer === 'declined' || waiting.answer === 'limit') return;
      const { webId } = state;
      setApproval(webId, waiting.origin, (current) => ({ ...current, answer: 'asking' }));
      try {
        // The prompting path every other request uses: the gate's memory and the app's limits apply.
        await originGate.allow(waiting.origin, undefined, { purpose: 'storage' });
      } catch (error) {
        const answer = answerFor(error);
        setApproval(webId, waiting.origin, (current) => ({ ...current, answer }));
        return;
      }
      // Allowed: the app rebuilds this window. One that is still here can already reach it.
      if (state.kind === 'connected' && state.webId === webId && state.approval?.origin === waiting.origin) {
        const { approval: _done, ...rest } = state;
        set(rest);
      }
    },
    inPodMode: () => podMode.isPodMode(),
    configCheck: () => checkConfig(deps.config),
  };

  return session;
}

/**
 * The errors after which a pod window may offer "Sign in again": the stored session is gone or
 * unusable, and nothing about the window itself is wrong. Not after a refused address (the app
 * would refuse it again), a used-up allowance, a wipe that did not finish or a window that is not
 * clean.
 */
const SIGN_IN_AGAIN_FROM: ReadonlySet<PodSessionErrorKind> = new Set<PodSessionErrorKind>([
  'session-ended',
  'restore-failed',
  'sign-in-failed',
  'sign-in-timed-out',
  'browser-open-failed',
  'request-failed',
  'approval-too-fast',
  'invalid-response',
  'sign-in-again-wait',
  'invalid-issuer',
]);

/** The errors of a sign-in that never succeeded, after which the person may type another address. */
const ANOTHER_ADDRESS_FROM: ReadonlySet<PodSessionErrorKind> = new Set<PodSessionErrorKind>([
  'invalid-issuer',
  'sign-in-failed',
  'sign-in-timed-out',
  'browser-open-failed',
  'request-failed',
  'approval-too-fast',
  'invalid-response',
  'sign-in-again-wait',
  'sign-in-again-limit',
  'origin-declined',
  'origin-limit',
]);

const hintOf = (typed: SignInInput): SignInHint => (typed.kind === 'webid' ? { kind: 'webid', webId: typed.webId } : { kind: 'issuer', issuer: typed.issuer });

const STORAGE_UNKNOWN_REASONS: ReadonlySet<StorageUnknownReason> = new Set<StorageUnknownReason>([
  'no-storage-declared',
  'profile-redirected',
  'storage-unconfirmed',
  'discovery-failed',
  'storage-ineligible',
  'server-storage-ineligible',
]);

/**
 * The connected state. When pod-auth found no storage for the WebID, its credentials go nowhere:
 * every pod request is sent as nobody, and the state says why.
 */
function connectedAs(webId: string, identity: SignedInIdentity): PodSessionState {
  const discovery = identity.storageDiscovery;
  if (discovery?.source !== 'none') return { kind: 'connected', webId };
  // pod-auth says who declared an ineligible storage; when it was the server, the profile has none.
  const reason = discovery.reason === 'storage-ineligible' && discovery.declaredBy === 'server' ? 'server-storage-ineligible' : discovery.reason;
  // A reason this build does not know yet reads as the plainest one.
  const storageUnknown: StorageUnknownReason = STORAGE_UNKNOWN_REASONS.has(reason as StorageUnknownReason)
    ? (reason as StorageUnknownReason)
    : 'no-storage-declared';
  return { kind: 'connected', webId, storageUnknown };
}

/** What came of a press of Allow for a background read's address, from the gate's refusal. */
function answerFor(error: unknown): OriginApprovalAnswer {
  switch (refusalOf(error)?.reason) {
    case 'declined':
      return 'declined';
    case 'limit':
      return 'limit';
    case 'too-fast':
      return 'too-fast';
    case 'busy':
      return 'busy';
    default:
      return 'failed';
  }
}

/** Maps a failure to a closed kind. Reads only `code`; never the message or any URL. */
function classify(error: unknown): PodSessionErrorKind {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'timed-out') return 'sign-in-timed-out';
  if (code === 'host-failed') return 'browser-open-failed';
  return 'sign-in-failed';
}

/** The window state and the app's requests. `requests` is absent only in a plain browser. */
export function realPodModePort(requests?: PodModeRequests): PodModePort {
  const deps = requests ? { requests } : {};
  return {
    isPodMode: () => isPodMode(),
    gate: () => gatePodMode(),
    finishing: () => {
      const host = readHostPodMode();
      return host !== null && !host.enabled && host.credentialsMayExist;
    },
    recordedIssuer: () => readHostPodMode()?.issuer ?? null,
    freshIssuer: () => readHostPodMode()?.freshConnect ?? null,
    requestEnter: (issuer) => enterPodMode({ issuer }, deps),
    consumeFresh: () => consumeFreshConnect(deps),
    requestReload: () => reloadPodWindow(deps),
    ...(requests ? { requestSignInAgain: () => requestSignInAgain(deps) } : {}),
    leave: () => leavePodMode(async () => undefined, deps),
    credentialsCleared: () => credentialsCleared(deps),
    ...(requests
      ? {
          admission: {
            known: () => {
              const host = readHostPodMode();
              return host === null ? [] : [...(host.issuer === undefined ? [] : [host.issuer]), ...host.storageOrigins];
            },
            request: (origin: string, purpose: OriginPurpose) => addStorageOrigin(origin, purpose, deps),
          },
        }
      : {}),
  };
}

/** True when a step of connecting or disconnecting is waiting for the next window to settle it. */
export function hasPendingStep(marker: Marker = localStorageMarker()): boolean {
  return marker.get() !== null;
}

export function localStorageMarker(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): Marker {
  const pick = () => storage ?? globalThis.localStorage;
  return {
    get() {
      try {
        const value = pick().getItem(MARKER_KEY);
        return (MARKER_VALUES as readonly (string | null)[]).includes(value) ? (value as MarkerValue) : null;
      } catch {
        return null;
      }
    },
    set(value) {
      try {
        if (value === null) pick().removeItem(MARKER_KEY);
        else pick().setItem(MARKER_KEY, value);
      } catch {
        // without it the person simply presses the button again
      }
    },
  };
}
