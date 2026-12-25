import { type OriginPurpose, parseOrigin } from '@storyteller/pod-mode';
import { parseSignInInput } from './issuer.js';

/** What the person typed, as pod-auth's login hint. Public addresses only. */
export type SignInHint = { kind: 'issuer'; issuer: string } | { kind: 'webid'; webId: string };

/**
 * What survives the window rebuilds of a sign-in that needs an origin approved: the hint the
 * person typed and, while waiting, the origin that was approved. Never a token, code, verifier
 * or callback URL. Cleared on success, decline, cancel and leave.
 */
export type PendingSignIn = { hint: SignInHint; origin?: string; purpose?: OriginPurpose };

const PURPOSES: readonly OriginPurpose[] = ['profile', 'storage', 'sign-in', 'app-identity'];

export interface PendingStore {
  get(): PendingSignIn | null;
  set(value: PendingSignIn | null): void;
}

const PENDING_KEY = 'artcraft.podSession.pending';
const SIGNED_IN_KEY = 'artcraft.podSession.signedIn';
const NEXT_KEY = 'artcraft.podSession.next';
const PROVIDER_NOT_TOLD_KEY = 'artcraft.podSession.providerNotTold';
const LAST_SERVICE_KEY = 'artcraft.podSession.lastService';
/** How long a typed address waits for the window to leave the one before it. */
const NEXT_FOR_MS = 2 * 60_000;

/**
 * What the person typed for the sign-in that last succeeded in pod mode, so "Sign in again" asks
 * pod-auth the same way (a typed WebID, or the provider). A public address only, like the pending
 * hint; cleared when the window leaves pod mode.
 */
export interface HintStore {
  get(): SignInHint | null;
  set(value: SignInHint | null): void;
}

/** The origin of the service the person last signed in with. No path, so no account name. */
export interface OriginStore {
  get(): string | null;
  set(origin: string | null): void;
}

/**
 * That a sign-out did not reach the provider, until a disconnect has said so. Yes or no only: not
 * who was signed in, nor where.
 */
export interface FlagStore {
  get(): boolean;
  set(value: boolean): void;
}

type PageStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Keeps one value in page storage. `read` re-validates it, because page storage is untrusted. */
function stored<T>(key: string, storage: PageStorage | undefined, read: (value: unknown) => T | null, write: (value: T) => unknown = (value) => value) {
  const pick = () => storage ?? globalThis.localStorage;
  return {
    get(): T | null {
      try {
        const raw = pick().getItem(key);
        return raw === null ? null : read(JSON.parse(raw));
      } catch {
        return null;
      }
    },
    set(value: T | null): void {
      try {
        if (value === null) pick().removeItem(key);
        else pick().setItem(key, JSON.stringify(write(value)));
      } catch {
        // without it the person types the address again
      }
    },
  };
}

/**
 * The address typed while the window was still in pod mode for another one: the window leaves that
 * first, and the ordinary window that follows asks about this one. Only for a short while, so an
 * address left behind by a crash never opens a question at a later start.
 */
export function localStorageNext(storage?: PageStorage, allowLoopbackHttp = false, now = () => Date.now()): HintStore {
  return stored<SignInHint>(
    NEXT_KEY,
    storage,
    (value) => {
      const { hint, at } = value as { hint?: unknown; at?: unknown };
      const age = typeof at === 'number' ? now() - at : -1;
      return age >= 0 && age <= NEXT_FOR_MS ? (validate({ hint }, allowLoopbackHttp)?.hint ?? null) : null;
    },
    (hint) => ({ hint, at: now() }),
  );
}

export function localStorageLastService(storage?: PageStorage, allowLoopbackHttp = false): OriginStore {
  return stored<string>(LAST_SERVICE_KEY, storage, (value) => parseOrigin(value, allowLoopbackHttp));
}

export function localStorageProviderNotTold(storage?: PageStorage): FlagStore {
  const flag = stored<true>(PROVIDER_NOT_TOLD_KEY, storage, (value) => (value === true ? true : null));
  return { get: () => flag.get() !== null, set: (value) => flag.set(value ? true : null) };
}

/** The origin the app is asked to confirm for this hint. */
export function originOfHint(hint: SignInHint, allowLoopback = false): string | null {
  try {
    return parseOrigin(new URL(hint.kind === 'issuer' ? hint.issuer : hint.webId).origin, allowLoopback);
  } catch {
    return null;
  }
}

export function localStoragePending(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, allowLoopbackHttp = false): PendingStore {
  const pick = () => storage ?? globalThis.localStorage;
  return {
    get() {
      try {
        const raw = pick().getItem(PENDING_KEY);
        if (raw === null) return null;
        return validate(JSON.parse(raw), allowLoopbackHttp);
      } catch {
        return null;
      }
    },
    set(value) {
      try {
        if (value === null) pick().removeItem(PENDING_KEY);
        else pick().setItem(PENDING_KEY, JSON.stringify(value));
      } catch {
        // without it the person simply types the address again
      }
    },
  };
}

export function localStorageSignedIn(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, allowLoopbackHttp = false): HintStore {
  const pick = () => storage ?? globalThis.localStorage;
  return {
    get() {
      try {
        const raw = pick().getItem(SIGNED_IN_KEY);
        if (raw === null) return null;
        return validate({ hint: JSON.parse(raw) }, allowLoopbackHttp)?.hint ?? null;
      } catch {
        return null;
      }
    },
    set(value) {
      try {
        if (value === null) pick().removeItem(SIGNED_IN_KEY);
        else pick().setItem(SIGNED_IN_KEY, JSON.stringify(value));
      } catch {
        // without it "Sign in again" asks the window's own address
      }
    },
  };
}

/** A value from page storage is untrusted: re-validate it the way fresh input is. */
function validate(value: unknown, allowLoopbackHttp: boolean): PendingSignIn | null {
  if (typeof value !== 'object' || value === null) return null;
  const { hint, origin, purpose } = value as { hint?: unknown; origin?: unknown; purpose?: unknown };
  if (typeof hint !== 'object' || hint === null) return null;
  const h = hint as Record<string, unknown>;
  let checked: SignInHint | null = null;
  if (h['kind'] === 'issuer' && typeof h['issuer'] === 'string') {
    const parsed = parseSignInInput(h['issuer'], allowLoopbackHttp);
    if (parsed?.kind === 'issuer') checked = { kind: 'issuer', issuer: parsed.issuer };
  } else if (h['kind'] === 'webid' && typeof h['webId'] === 'string') {
    const parsed = parseSignInInput(h['webId'], allowLoopbackHttp);
    if (parsed?.kind === 'webid') checked = { kind: 'webid', webId: parsed.webId };
  }
  if (checked === null) return null;
  if (origin === undefined) return { hint: checked };
  const pendingOrigin = parseOrigin(origin, allowLoopbackHttp);
  if (pendingOrigin === null) return null;
  const checkedPurpose = PURPOSES.find((p) => p === purpose);
  return { hint: checked, origin: pendingOrigin, ...(checkedPurpose ? { purpose: checkedPurpose } : {}) };
}
