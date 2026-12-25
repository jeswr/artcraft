import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PodSessionConfig } from './config.js';
import { type AuthOptions, createPodSession, localStorageMarker, type PodSessionDeps } from './pod-session.js';
import { StorageOriginRefused } from './storage-origins.js';
import { STORAGE_UNKNOWN_TEXT } from './messages.js';
import type { PodSessionState } from './state.js';
import type { PendingSignIn, SignInHint } from './pending.js';
import { fakeAuth, fakePodMode, memoryFlag, memoryHint, memoryMarker, memoryOrigin, memoryPending, trackSignIn } from './testing.js';
import type { WipeOutcome } from './wipe.js';

const ISSUER = 'https://login.example';
const WEBID = 'https://pod.example/alice/profile/card#me';
const CONFIG: PodSessionConfig = {
  clientId: 'https://artcraft.example/solid-client-id.jsonld',
  redirectUri: 'ai.artcraft.app:/oauth/callback',
  allowLoopbackHttp: false,
};

afterEach(() => vi.restoreAllMocks());

function setup(options: {
  podWindow?: boolean;
  marker?: Parameters<typeof memoryMarker>[0];
  issuer?: string | null;
  shell?: 'ok' | 'not-pod-window' | 'window-not-clean' | 'policy-not-applied';
  flagged?: boolean;
  fresh?: string | null;
  /** Where the app's dialogs said the browser opens; by default the approved address. */
  signInAt?: string[];
  consumeFails?: boolean;
  answer?: 'requested' | 'declined' | 'too-fast' | 'throws';
  leaveFails?: boolean;
  auth?: ReturnType<typeof fakeAuth>;
  config?: PodSessionConfig;
  selfTest?: PodSessionDeps['selfTest'];
  wipe?: (call: number) => Promise<WipeOutcome> | WipeOutcome;
  createAuth?: () => ReturnType<typeof fakeAuth>;
  /** What the typed sign-in left in page storage; by default a typed issuer matching `fresh`. */
  pending?: PendingSignIn | null;
  listed?: string[];
  addAnswer?: Parameters<typeof fakePodMode>[0]['addAnswer'];
  /** What the last successful sign-in typed. */
  signedIn?: SignInHint | null;
  /** The service kept from the last sign-in, and another address on its way through a disconnect. */
  lastService?: string | null;
  next?: SignInHint | null;
  providerNotTold?: ReturnType<typeof memoryFlag>;
  againAnswer?: NonNullable<Parameters<typeof fakePodMode>[0]>['againAnswer'];
  againAvailable?: boolean;
} = {}) {
  const podMode = fakePodMode({
    podWindow: options.podWindow ?? false,
    shell: options.shell ?? 'ok',
    flagged: options.flagged ?? false,
    issuer: options.issuer ?? null,
    fresh: options.fresh ?? null,
    signInAt: options.signInAt ?? null,
    consumeFails: options.consumeFails ?? false,
    answer: options.answer ?? 'requested',
    leaveFails: options.leaveFails ?? false,
    againAnswer: options.againAnswer ?? 'requested',
    againAvailable: options.againAvailable ?? true,
    ...(options.listed || options.addAnswer ? { listed: options.listed ?? [], addAnswer: options.addAnswer ?? 'requested' } : {}),
  });
  const pending = memoryPending(options.pending !== undefined ? options.pending : options.fresh ? { hint: { kind: 'issuer', issuer: options.fresh } } : null);
  const marker = memoryMarker(options.marker ?? null);
  const signedIn = memoryHint(options.signedIn ?? null);
  const lastService = memoryOrigin(options.lastService ?? null);
  const next = memoryHint(options.next ?? null);
  const providerNotTold = options.providerNotTold ?? memoryFlag();
  const auth = options.auth ?? fakeAuth();
  const order: string[] = [];
  const createAuth = vi.fn((_options?: AuthOptions) => {
    order.push('createAuth');
    return options.createAuth ? options.createAuth() : auth;
  });
  let wipes = 0;
  const signIns = trackSignIn();
  const wipeStores = vi.fn(async (): Promise<WipeOutcome> => {
    order.push('wipe');
    return (await options.wipe?.(wipes++)) ?? 'wiped';
  });
  const session = createPodSession({
    config: options.config ?? CONFIG,
    createAuth,
    wipeStores,
    podMode,
    marker,
    pending,
    signedIn,
    lastService,
    next,
    providerNotTold,
    onSignIn: signIns.onSignIn,
    selfTest: options.selfTest ?? (async () => ({ ok: true })),
  });
  const states: PodSessionState[] = [];
  session.subscribe((s) => states.push(s));
  return { session, podMode, marker, pending, signedIn, lastService, next, providerNotTold, auth, createAuth, wipeStores, order, states, signIn: signIns.done };
}

describe('connect', () => {
  it('validates the issuer, asks the app, and leaves the sign-in to the rebuilt window', async () => {
    const t = setup();
    await t.session.connect(`  ${ISSUER}/ `);
    expect(t.podMode.entered).toEqual([ISSUER]);
    expect(t.marker.value).toBeNull(); // the approval lives in the app, not in page storage
    expect(t.session.getState()).toEqual({ kind: 'connecting', issuer: ISSUER });
    // Nothing that could hold credentials is created in this window.
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it.each(['', 'login', 'login.example/?next=1', 'javascript:alert(1)', 'https://u:p@login.example', 'http://login.example', 'http://localhost:3000'])(
    'refuses %j without asking the app',
    async (input) => {
      const t = setup();
      await t.session.connect(input);
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-issuer' });
      expect(t.podMode.entered).toEqual([]);
      expect(t.marker.value).toBeNull();
    },
  );

  it('accepts http://localhost only when the config allows it', async () => {
    const t = setup({ config: { ...CONFIG, allowLoopbackHttp: true } });
    await t.session.connect('http://localhost:3000');
    expect(t.podMode.entered).toEqual(['http://localhost:3000']);
  });

  it('records that the person declined and clears the marker', async () => {
    const t = setup({ answer: 'declined' });
    await t.session.connect(ISSUER);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'declined' });
    expect(t.marker.value).toBeNull();
  });

  it.each([
    ['refused_origin', 'connect-declined-earlier'],
    ['cooling_down', 'approval-wait'],
    ['busy', 'approval-wait'],
    ['too_many_prompts', 'connect-limit'],
    ['window_failed', 'request-failed'],
  ] as const)('tells a refusal the app gives without a dialog (%s) from a failure, and forgets what was typed', async (word, error) => {
    const t = setup();
    t.podMode.requestEnter = async () => {
      throw word;
    };
    await t.session.connect(ISSUER);
    expect(t.session.getState()).toEqual({ kind: 'error', error });
    expect(t.pending.value).toBeNull();
  });

  it('reports request-failed and clears the marker when the app refuses', async () => {
    const t = setup({ answer: 'throws' });
    await t.session.connect(ISSUER);
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' });
    expect(t.marker.value).toBeNull();
  });

  it.each([
    ['the placeholder client', { ...CONFIG, clientId: 'https://client-id.placeholder.invalid/artcraft/solid-client-id.jsonld' }, 'not-configured'],
    ['a client that is not a URL', { ...CONFIG, clientId: 'nope' }, 'invalid-config'],
    ['a redirect without a reverse-domain scheme', { ...CONFIG, redirectUri: 'artcraft:/oauth/callback' }, 'invalid-config'],
  ] as const)('refuses %s before asking the app', async (_name, config, error) => {
    const t = setup({ config });
    await t.session.connect(ISSUER);
    expect(t.session.getState()).toEqual({ kind: 'error', error });
    expect(t.podMode.entered).toEqual([]);
  });

  it('does nothing in a pod window where a sign-in has worked', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, signedIn: { kind: 'issuer', issuer: ISSUER } });
    await t.session.start();
    t.states.length = 0;
    await t.session.connect('https://other.example');
    expect(t.podMode.entered).toEqual([]);
    expect(t.states).toEqual([]);
  });

  it('is refused when the window is unsupported', async () => {
    const t = setup({ selfTest: async () => ({ ok: false, reason: 'web-locks-missing' }) });
    await t.session.connect(ISSUER);
    expect(t.session.getState()).toEqual({ kind: 'unsupported', reason: 'web-locks-missing' });
    expect(t.podMode.entered).toEqual([]);
  });
});

describe('start in a pod window', () => {
  it('signs in by itself after an accepted dialog: spends the grant once, wipes, then goes to the approved issuer', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.podMode.log).toEqual(['consume']);
    expect(t.order).toEqual(['wipe', 'createAuth']);
    expect(t.auth.loginHints).toEqual([{ issuer: ISSUER }]);
    expect(t.session.getState()).toEqual({ kind: 'signing-in', issuer: ISSUER });
    t.auth.finish(WEBID);
    await t.signIn();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    expect(t.session.getFetch()).toBe(t.auth.fetch);
  });

  it('a stray reload finds the grant and the hint spent, and only restores', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    // The page reloads without the app: its script still names the fresh connect, the app has no grant left.
    const auth = fakeAuth({ restored: WEBID });
    const podMode = fakePodMode({ podWindow: true, issuer: ISSUER, fresh: ISSUER, consumeFails: true });
    for (const pending of [t.pending, memoryPending({ hint: { kind: 'issuer', issuer: ISSUER } })]) {
      const reloaded = createPodSession({ config: CONFIG, createAuth: () => auth, wipeStores: t.wipeStores, podMode, marker: memoryMarker(), pending, signedIn: memoryHint(), selfTest: async () => ({ ok: true }) });
      const wipes = t.wipeStores.mock.calls.length;
      await reloaded.start();
      expect(reloaded.getState()).toEqual({ kind: 'connected', webId: WEBID });
      expect(auth.calls).not.toContain('login');
      expect(pending.value).toBeNull();
      // A restore must not lose the stored session to a sign-in's wipe.
      expect(t.wipeStores).toHaveBeenCalledTimes(wipes);
    }
  });

  it('gives background readers no fetch when pod-auth has no non-interactive one, never the interactive fetch', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    delete (t.auth as { nonInteractiveFetch?: typeof fetch }).nonInteractiveFetch;
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID);
    await started;
    expect(t.session.getFetch()).not.toBeNull();
    expect(t.session.getBackgroundFetch()).toBeNull();
  });

  it('hands background readers the fetch that never asks for the person', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    expect(t.session.getBackgroundFetch()).toBeNull();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID);
    await started;
    expect(t.session.getBackgroundFetch()).toBe(t.auth.nonInteractiveFetch);
    expect(t.session.getBackgroundFetch()).not.toBe(t.session.getFetch());
    // Its reads answer 401 instead of asking for the person; when pod-auth then reports the
    // stored sign-in gone, the session ends as it would after a refused browser request.
    t.auth.expire();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'session-ended' });
    expect(t.session.getBackgroundFetch()).toBeNull();
  });

  it('says when pod-auth found no storage for the WebID, and why', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID, { source: 'none', reason: 'no-storage-declared' });
    await started;
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, storageUnknown: 'no-storage-declared' });
  });

  it('keeps a failed discovery apart from a profile that names no storage', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID, { source: 'none', reason: 'discovery-failed' });
    await started;
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, storageUnknown: 'discovery-failed' });
  });

  it('tells an ineligible storage the server named apart from one the profile named', async () => {
    const reasonFor = async (declaredBy: string) => {
      const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
      await t.session.start();
      const started = t.signIn();
      await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
      t.auth.finish(WEBID, { source: 'none', reason: 'storage-ineligible', declaredBy });
      await started;
      const state = t.session.getState();
      return state.kind === 'connected' ? state.storageUnknown : undefined;
    };
    const byProfile = await reasonFor('profile');
    const byServer = await reasonFor('server');
    expect(byProfile).toBeDefined();
    expect(byServer).toBeDefined();
    expect(byServer).not.toBe(byProfile);
    // The profile names no storage in the server case, so its sentence must not send the person to it.
    expect(STORAGE_UNKNOWN_TEXT[byServer!]).not.toMatch(/address in your profile is/);
    expect(STORAGE_UNKNOWN_TEXT[byProfile!]).toMatch(/address in your profile is/);
  });

  it('restores a remembered session when no sign-in was asked for', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it('does not call a restored session connected when it has no WebID', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restoredWithoutWebId: true }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'disconnected' });
    expect(t.auth.calls).toEqual(['restore', 'dispose']);
  });

  it('never builds pod-auth when the shell says this is not a pod window', async () => {
    const t = setup({ podWindow: true, shell: 'not-pod-window', issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'window-not-clean' });
    expect(t.createAuth).not.toHaveBeenCalled();
  });

  it('stays disconnected when there is nothing to restore', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'disconnected' });
    expect(t.auth.calls).toEqual(['restore', 'dispose']);
  });

  // It used to say only that the pod is not connected, as if it had never been.
  it('says that the sign-in ended when the person had signed in here and nothing is left to restore', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, signedIn: { kind: 'issuer', issuer: ISSUER } });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'session-ended' });
    expect(t.session.canSignInAgain()).toBe(true);
    // It was connected once, so the address is not the thing to change.
    expect(t.session.canTryAnotherAddress()).toBe(false);
  });

  describe('while the provider is failing', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    /** As pod-auth does: any failed read ends in "no session" with the stored sign-in kept. */
    function failing(answer: () => Promise<Response>, options: { expires?: boolean; againAnswer?: 'declined' | 'too-fast' } = {}) {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn(answer));
      const built: ReturnType<typeof fakeAuth>[] = [];
      const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], ...(options.againAnswer ? { againAnswer: options.againAnswer } : {}) });
      t.createAuth.mockImplementation((given) => {
        const auth = fakeAuth();
        auth.restore = async () => {
          const response = await given!.fetch!(`${ISSUER}/token`).catch(() => null);
          if (response?.ok) return { webId: WEBID };
          if (options.expires) auth.expire();
          return null;
        };
        built.push(auth);
        return auth;
      });
      return { ...t, built };
    }

    it.each([
      ['a server error', async () => new Response('', { status: 503 })],
      ['no answer', async () => Promise.reject(new TypeError('failed'))],
    ])('after %s it offers Try again and reconnects by itself once the provider is back', async (_name, broken) => {
      // Used to say "not connected" with only a full sign-in on offer, and never tried again.
      let answer: () => Promise<Response> = broken;
      const t = failing(() => answer());
      await t.session.start();
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'restore-failed' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(t.built).toHaveLength(2);
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'restore-failed' });
      answer = async () => new Response('ok');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.session.getState()).toMatchObject({ kind: 'connected', webId: WEBID });
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(t.built).toHaveLength(3);
      expect(t.wipeStores).not.toHaveBeenCalled();
    });

    it('a sign-in the provider ended is not taken for an outage', async () => {
      const t = failing(async () => new Response('', { status: 503 }), { expires: true });
      await t.session.start();
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'session-ended' });
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(t.built).toHaveLength(1);
    });

    it('a press of Try again during its own attempt gets that answer', async () => {
      let answer: () => Promise<Response> = async () => new Response('', { status: 503 });
      const t = failing(() => answer());
      await t.session.start();
      let release: (response: Response) => void = () => undefined;
      answer = () => new Promise((resolve) => (release = resolve));
      await vi.advanceTimersByTimeAsync(15_000);
      const pressed = t.session.retry();
      release(new Response('ok'));
      await pressed;
      expect(t.session.getState()).toMatchObject({ kind: 'connected' });
      expect(t.built).toHaveLength(2);
    });

    it('a "Sign in again" that came to nothing during an attempt does not end the retries', async () => {
      let answer: () => Promise<Response> = async () => new Response('', { status: 503 });
      const t = failing(() => answer(), { againAnswer: 'too-fast' });
      await t.session.start();
      let release: (response: Response) => void = () => undefined;
      answer = () => new Promise((resolve) => (release = resolve));
      await vi.advanceTimersByTimeAsync(15_000);
      await t.session.signInAgain();
      release(new Response('', { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'approval-too-fast' });
      // And once more, during the next attempt, which answers only much later.
      answer = () => new Promise((resolve) => (release = resolve));
      await vi.advanceTimersByTimeAsync(60_000);
      await t.session.signInAgain();
      await vi.advanceTimersByTimeAsync(300_000);
      release(new Response('', { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
      answer = async () => new Response('ok');
      await vi.advanceTimersByTimeAsync(900_000);
      expect(t.session.getState()).toMatchObject({ kind: 'connected' });
    });

    it('a declined "Sign in again" keeps trying the stored sign-in', async () => {
      let answer: () => Promise<Response> = async () => new Response('', { status: 503 });
      const t = failing(() => answer(), { againAnswer: 'declined' });
      await t.session.start();
      await t.session.signInAgain();
      expect(t.session.getState()).toEqual({ kind: 'error', error: 'restore-failed' });
      answer = async () => new Response('ok');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.session.getState()).toMatchObject({ kind: 'connected' });
    });

    it('an attempt that ends while the person is disconnecting does not stop the sign-out from reaching the provider', async () => {
      let answer: () => Promise<Response> = async () => new Response('', { status: 503 });
      const t = failing(() => answer());
      await t.session.start();
      let release: (response: Response) => void = () => undefined;
      answer = () => new Promise((resolve) => (release = resolve));
      await vi.advanceTimersByTimeAsync(15_000);
      const auth = t.built[1]!;
      let signedOut: () => void = () => undefined;
      auth.logout = () => {
        auth.calls.push('logout');
        return new Promise((resolve) => (signedOut = resolve));
      };
      const left = t.session.leave();
      release(new Response('ok'));
      await vi.advanceTimersByTimeAsync(0);
      expect(auth.calls).toEqual(['logout']);
      signedOut();
      await left;
      expect(auth.calls).toEqual(['logout', 'dispose']);
      expect(t.session.getState()).toMatchObject({ kind: 'disconnected' });
    });

    it('stops trying once the person disconnects, and an answer that comes later does not reconnect', async () => {
      let answer: () => Promise<Response> = async () => new Response('', { status: 503 });
      const t = failing(() => answer());
      await t.session.start();
      let release: (response: Response) => void = () => undefined;
      answer = () => new Promise((resolve) => (release = resolve));
      await vi.advanceTimersByTimeAsync(15_000);
      await t.session.leave();
      release(new Response('ok'));
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(t.session.getState()).toMatchObject({ kind: 'disconnected' });
      expect(t.built.length).toBeLessThanOrEqual(3);
    });
  });

  it('reports a closed error when restore fails', async () => {
    const t = setup({ podWindow: true, auth: fakeAuth({ restoreError: new Error('https://x/?code=SECRET') }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'restore-failed' });
    expect(JSON.stringify(t.states)).not.toContain('SECRET');
  });

  it('never builds pod-auth when analytics already ran in this window', async () => {
    const t = setup({ podWindow: true, shell: 'window-not-clean', issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'window-not-clean' });
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it('never builds pod-auth when no narrowing policy is confirmed, for a sign-in, a restore or a leave', async () => {
    const t = setup({ podWindow: true, shell: 'policy-not-applied', issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'policy-not-applied' });
    expect(t.createAuth).not.toHaveBeenCalled();
    await t.session.leave();
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
    const restoring = setup({ podWindow: true, shell: 'policy-not-applied' });
    await restoring.session.start();
    expect(restoring.session.getState()).toEqual({ kind: 'error', error: 'policy-not-applied' });
    expect(restoring.createAuth).not.toHaveBeenCalled();
  });

  it('refuses a bad config inside the pod window too, without building pod-auth', async () => {
    const t = setup({ podWindow: true, config: { ...CONFIG, clientId: 'http://client.example/id' } });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-config' });
    expect(t.createAuth).not.toHaveBeenCalled();
  });

  it('lets a record loaded from disk restore a session but never start a fresh sign-in', async () => {
    // No approval in this process (fresh is null): even a page-written marker changes nothing.
    const t = setup({ podWindow: true, issuer: ISSUER, marker: 'done', auth: fakeAuth({ restored: WEBID }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    expect(t.wipeStores).not.toHaveBeenCalled();
    expect(t.auth.calls).not.toContain('login');
    expect(() => t.signIn()).toThrow();
    expect(t.podMode.log).not.toContain('consume');
  });

  it('ignores an approval for any issuer other than the recorded one', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: 'https://attacker.example' });
    await t.session.start();
    expect(t.podMode.log).not.toContain('consume');
    expect(t.auth.calls).not.toContain('login');
  });

  it('restores instead of signing in when the grant is gone or is for another address', async () => {
    const gone = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, consumeFails: true });
    const other = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    other.podMode.consumeFresh = async () => ({ origin: 'https://other.example', signInAt: ['https://other.example'] });
    for (const t of [gone, other]) {
      await t.session.start();
      expect(t.auth.calls).toContain('restore');
      expect(t.auth.calls).not.toContain('login');
      expect(t.wipeStores).not.toHaveBeenCalled();
      expect(t.session.canSignInAgain()).toBe(true);
    }
  });

  it('ignores a page-written connect word: only an approved dialog counts', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, marker: 'connect' as never, auth: fakeAuth() });
    await t.session.start();
    expect(t.auth.calls).not.toContain('login');
    expect(t.marker.value).toBeNull();
  });

  it('clears a stale marker in an ordinary window and does nothing else', async () => {
    const t = setup({ marker: 'leave' });
    await t.session.start();
    expect(t.marker.value).toBeNull();
    expect(t.session.getState()).toEqual({ kind: 'disconnected' });
    expect(t.createAuth).not.toHaveBeenCalled();
  });

  it('finishes a wipe left pending before pod-auth opens anything, then goes on', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, marker: 'wipe' });
    await t.session.start();
    expect(t.order.slice(0, 2)).toEqual(['wipe', 'createAuth']);
    expect(t.marker.value).toBeNull();
  });

  it('reports wipe-failed and builds nothing when a pending wipe still cannot finish', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, marker: 'wipe', wipe: () => 'deferred' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.marker.value).toBe('wipe');
  });
});

describe('an ordinary window that may still hold pod credentials', () => {
  it('shows only the finish flow: deletes first, never opens pod-auth, then asks the shell to clear the flag', async () => {
    const t = setup({ flagged: true });
    await t.session.start();
    expect(t.session.finishing()).toBe(true);
    expect(t.order).toEqual(['wipe']);
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.podMode.log).toEqual(['cleared']);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
  });

  it('does not clear the flag when the delete cannot finish, and says so', async () => {
    const t = setup({ flagged: true, wipe: () => 'deferred' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.podMode.log).not.toContain('cleared');
  });

  it('finishes a disconnect that the pod window handed over: wipes again, then clears the flag, and keeps the answer', async () => {
    // The pod window asked the shell to leave and left its answer; the shell keeps the flag set.
    const t = setup({ flagged: true, marker: 'done' });
    await t.session.start();
    expect(t.order).toEqual(['wipe']);
    expect(t.podMode.log).toEqual(['cleared']);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
    const failed = setup({ flagged: true, marker: 'done-revocation-failed' });
    await failed.session.start();
    expect(failed.podMode.log).toEqual(['cleared']);
    expect(failed.session.getState()).toEqual({ kind: 'signed-out-locally' });
  });

  it('an interrupted disconnect (the flag survived a restart) is finished before anything else runs', async () => {
    // No marker at all: the previous window was gone before it could write one.
    const t = setup({ flagged: true });
    await t.session.start();
    expect(t.order).toEqual(['wipe']);
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.podMode.log).toEqual(['cleared']);
  });

  it('keeps asking to finish for as long as the wipe cannot be confirmed', async () => {
    const t = setup({ flagged: true, wipe: () => 'deferred' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.podMode.log).toEqual([]);
    expect(t.session.finishing()).toBe(true);
  });

  it('refuses to connect while credentials may exist', async () => {
    const t = setup({ flagged: true, wipe: () => 'deferred' });
    await t.session.connect(ISSUER);
    expect(t.podMode.entered).toEqual([]);
  });

  it('can be retried with Leave', async () => {
    let call = 0;
    const t = setup({ flagged: true, wipe: () => (call++ === 0 ? 'deferred' : 'wiped') });
    await t.session.start();
    await t.session.leave();
    expect(t.podMode.log).toContain('cleared');
  });
});

describe('sign-in failures', () => {
  async function connectThen(act: (t: ReturnType<typeof setup>) => void | Promise<void>, options: Parameters<typeof setup>[0] = {}) {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, ...options });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    await act(t);
    await started;
    return t;
  }

  it('maps pod-auth codes to closed kinds and scrubs the stores', async () => {
    for (const [code, kind] of [['timed-out', 'sign-in-timed-out'], ['host-failed', 'browser-open-failed'], ['other', 'sign-in-failed']] as const) {
      const t = await connectThen((x) => x.auth.fail(Object.assign(new Error('https://x/?code=SECRET'), { code })));
      expect(t.session.getState()).toEqual({ kind: 'error', error: kind });
      expect(t.auth.calls).toContain('logout');
      expect(t.wipeStores).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(t.states)).not.toContain('SECRET');
    }
  });

  it('logs out and wipes when login resolves without a WebID', async () => {
    const t = await connectThen((x) => x.auth.finish(null));
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'sign-in-failed' });
    expect(t.auth.calls).toEqual(['login', 'logout', 'dispose']);
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
    expect(t.session.getFetch()).toBeNull();
  });

  it('logs out and wipes when login finishes after the person cancelled', async () => {
    const auth = fakeAuth();
    // A pod-auth whose login does not honour the signal and still resolves with a session.
    auth.login = async (_hint, { signal }) => {
      auth.calls.push('login');
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      return { webId: WEBID };
    };
    const t = await connectThen((x) => x.session.cancel(), { auth });
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
    expect(t.auth.calls).toEqual(['login', 'logout', 'dispose']);
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
    expect(t.session.getFetch()).toBeNull();
  });

  it('logs out and wipes when the person cancels', async () => {
    const t = await connectThen((x) => x.session.cancel());
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
    expect(t.auth.calls).toEqual(['login', 'logout', 'dispose']);
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
  });

  it('does not build pod-auth when the person cancels while the starting wipe runs', async () => {
    let release: () => void = () => undefined;
    const t = setup({
      podWindow: true,
      issuer: ISSUER,
      fresh: ISSUER,
      wipe: (call) => (call === 0 ? new Promise<WipeOutcome>((resolve) => (release = () => resolve('wiped'))) : 'wiped'),
    });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.session.getState().kind).toBe('signing-in'));
    t.session.cancel();
    release();
    await started;
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
  });

  it('does not begin when the starting wipe is only queued', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, wipe: () => 'deferred' });
    await t.session.start();
    await t.signIn();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.createAuth).not.toHaveBeenCalled();
  });

  it('remembers a delete that could not finish after a failed sign-in, so the next window does it first', async () => {
    const t = await connectThen((x) => x.auth.fail(Object.assign(new Error('x'), { code: 'timed-out' })), {
      wipe: (call) => (call === 0 ? 'wiped' : 'deferred'),
    });
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'sign-in-timed-out' });
    expect(t.marker.value).toBe('wipe');
  });

  it('remembers a failed revocation too when that delete could not finish', async () => {
    const t = await connectThen((x) => x.auth.fail(Object.assign(new Error('x'), { code: 'timed-out' })), {
      auth: fakeAuth({ logoutError: new Error('down') }),
      wipe: (call) => {
        if (call > 0) throw new Error('blocked');
        return 'wiped';
      },
    });
    expect(t.marker.value).toBe('leave-revocation-failed');
  });

  it('builds pod-auth inside the guarded section: a throwing factory is a closed error', async () => {
    const t = setup({
      podWindow: true,
      issuer: ISSUER,
      fresh: ISSUER,
      createAuth: () => {
        throw new Error('https://x/?code=SECRET');
      },
    });
    await t.session.start();
    await t.signIn();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'sign-in-failed' });
    expect(JSON.stringify(t.states)).not.toContain('SECRET');
  });

  it('scrubs even when the scrub itself fails, and reports the first failure', async () => {
    const t = await connectThen((x) => x.auth.fail(Object.assign(new Error('x'), { code: 'timed-out' })), {
      auth: fakeAuth({ logoutError: new Error('down') }),
      wipe: (call) => {
        if (call > 0) throw new Error('blocked');
        return 'wiped';
      },
    });
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'sign-in-timed-out' });
  });
});

describe('cancel while waiting for the browser', () => {
  /**
   * A pod-auth like the one in the webview: its login waits for the provider's callback and does
   * not settle when the attempt's signal aborts. `callback` delivers the callback later.
   */
  function deafAuth() {
    const auth = fakeAuth();
    let deliver: (identity: { webId: string | null }) => void = () => undefined;
    auth.login = (hint) => {
      auth.calls.push('login');
      auth.loginHints.push(hint);
      return new Promise((resolve) => {
        deliver = resolve;
      });
    };
    return { auth, callback: (webId: string) => deliver({ webId }) };
  }

  async function waiting() {
    const { auth, callback } = deafAuth();
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, auth });
    await t.session.start();
    let finished = false;
    const started = t.signIn().then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.session.getState().kind).toBe('signing-in');
    return { t, started, callback, finished: () => finished };
  }

  it('takes effect at once, then logs out and wipes without waiting for the browser', async () => {
    const { t, started, finished } = await waiting();
    t.session.cancel();
    // Synchronously: the wait is over and the page says the sign-in was cancelled.
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
    expect(t.pending.value).toBeNull();
    // The login never settles, and the attempt still ends: logged out, disposed, stores wiped.
    await started;
    expect(finished()).toBe(true);
    expect(t.auth.calls).toEqual(['login', 'logout', 'dispose']);
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
    expect(t.marker.value).toBeNull();
    expect(t.session.getFetch()).toBeNull();
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
  });

  it('ignores a callback that arrives after the cancel: no session, no error', async () => {
    const { t, started, callback } = await waiting();
    t.session.cancel();
    await started;
    const before = t.states.length;
    callback(WEBID);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.states.length).toBe(before);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
    expect(t.states.some((s) => s.kind === 'connected' || s.kind === 'error')).toBe(false);
    expect(t.session.getFetch()).toBeNull();
    expect(t.signedIn.value).toBeNull();
    expect(t.pending.value).toBeNull();
  });

  it('can sign in again after a cancel, and the rebuilt window connects', async () => {
    const { t, started, callback } = await waiting();
    t.session.cancel();
    await started;
    expect(t.session.canSignInAgain()).toBe(true);
    await t.session.signInAgain();
    expect(t.podMode.log).toContain('sign-in-again');
    const hint = t.pending.value;
    expect(hint).not.toBeNull();
    // The shell rebuilds the window with a fresh grant; the new page reads the same storage.
    const auth = fakeAuth();
    const nextSignIn = trackSignIn();
    const next = createPodSession({
      config: CONFIG,
      createAuth: () => auth,
      wipeStores: async () => 'wiped',
      podMode: fakePodMode({ podWindow: true, issuer: ISSUER, fresh: ISSUER }),
      marker: t.marker,
      pending: t.pending,
      signedIn: t.signedIn,
      onSignIn: nextSignIn.onSignIn,
      selfTest: async () => ({ ok: true }),
    });
    await next.start();
    await vi.waitFor(() => expect(auth.calls).toContain('login'));
    // The cancelled attempt's callback arriving now changes neither window.
    callback(WEBID);
    auth.finish(WEBID);
    await nextSignIn.done();
    expect(next.getState()).toMatchObject({ kind: 'connected', webId: WEBID });
    // The old window waits for its rebuild; its late callback connected nothing there.
    expect(t.session.getState().kind).toBe('connecting');
    expect(t.states.some((s) => s.kind === 'connected' || s.kind === 'error')).toBe(false);
    expect(t.session.getFetch()).toBeNull();
  });

  it("wipes even when the waiting pod-auth's logout never answers", async () => {
    const { t, started } = await waiting();
    t.auth.logout = () => {
      t.auth.calls.push('logout');
      return new Promise<void>(() => undefined);
    };
    vi.useFakeTimers();
    try {
      t.session.cancel();
      expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.auth.calls).toEqual(['login', 'logout']);
      expect(t.wipeStores).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await started;
    } finally {
      vi.useRealTimers();
    }
    expect(t.auth.calls).toEqual(['login', 'logout', 'dispose']);
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
    // Wiped, so nothing is left for the next window to delete, and the answer is unchanged.
    expect(t.marker.value).toBeNull();
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
  });

  function hangingLogout(t: Awaited<ReturnType<typeof waiting>>['t']) {
    t.auth.logout = () => {
      t.auth.calls.push('logout');
      return new Promise<void>(() => undefined);
    };
  }

  it('keeps the hint of a Sign in again pressed while the cancelled attempt is still finishing (delta review 2)', async () => {
    const { t, started } = await waiting();
    hangingLogout(t);
    vi.useFakeTimers();
    try {
      t.session.cancel();
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.session.canSignInAgain()).toBe(true);
      await t.session.signInAgain();
      expect(t.pending.value).not.toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      await started;
    } finally {
      vi.useRealTimers();
    }
    // The old attempt's end did not take the new hint with it: the rebuilt window signs in.
    expect(t.pending.value).not.toBeNull();
    const next = createPodSession({
      config: CONFIG,
      createAuth: () => fakeAuth(),
      wipeStores: async () => 'wiped',
      podMode: fakePodMode({ podWindow: true, issuer: ISSUER, fresh: ISSUER }),
      marker: t.marker,
      pending: t.pending,
      signedIn: t.signedIn,
      selfTest: async () => ({ ok: true }),
    });
    await next.start();
    expect(next.getState().kind).toBe('signing-in');
  });

  it('marks the wipe as owed from the cancel until the attempt has wiped (delta review 3)', async () => {
    const { t, started } = await waiting();
    hangingLogout(t);
    vi.useFakeTimers();
    try {
      t.session.cancel();
      // Before the stores are wiped the answer already shows; the mark makes a quit now safe.
      expect(t.session.getState()).toMatchObject({ kind: 'disconnected', outcome: 'cancelled' });
      expect(t.marker.value).toBe('wipe');
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.wipeStores).toHaveBeenCalledTimes(1);
      // A window that starts now deletes the stores before anything opens them.
      const wipes: string[] = [];
      const createAuth = vi.fn(() => fakeAuth());
      const next = createPodSession({
        config: CONFIG,
        createAuth,
        wipeStores: async () => {
          wipes.push(createAuth.mock.calls.length === 0 ? 'before-auth' : 'after-auth');
          return 'wiped';
        },
        podMode: fakePodMode({ podWindow: true, issuer: ISSUER }),
        marker: memoryMarker('wipe'),
        pending: memoryPending(),
        signedIn: memoryHint(),
        selfTest: async () => ({ ok: true }),
      });
      await next.start();
      expect(wipes[0]).toBe('before-auth');
      await vi.advanceTimersByTimeAsync(10_000);
      await started;
    } finally {
      vi.useRealTimers();
    }
    expect(t.wipeStores).toHaveBeenCalledTimes(2);
    expect(t.marker.value).toBeNull();
  });

  it('says the browser was opened only when the cancelled attempt had opened it (delta review 7)', async () => {
    const { t, started } = await waiting();
    t.session.cancel();
    await started;
    expect(t.session.getState()).not.toHaveProperty('browserOpened');
  });

  it("hands the sign-in's pod-auth the attempt's cancellation, and a restore's none", async () => {
    const { t, started } = await waiting();
    const options = t.createAuth.mock.calls[0]?.[0] as { signal?: AbortSignal } | undefined;
    expect(options?.signal?.aborted).toBe(false);
    t.session.cancel();
    expect(options?.signal?.aborted).toBe(true);
    await started;
    const restored = setup({ podWindow: true, issuer: ISSUER });
    await restored.session.start();
    expect(restored.createAuth).toHaveBeenCalled();
    expect((restored.createAuth.mock.calls[0]?.[0] as { signal?: AbortSignal }).signal).toBeUndefined();
  });

  it('a leave during the wait is not replaced by the cancelled answer', async () => {
    const { t, started } = await waiting();
    const leaving = t.session.leave();
    await started;
    await leaving;
    expect(t.states.some((s) => s.kind === 'disconnected' && s.outcome === 'cancelled')).toBe(false);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
  });
});

describe('leave', () => {
  async function connected(options: Parameters<typeof setup>[0] = {}) {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }), ...options });
    await t.session.start();
    expect(t.session.getState().kind).toBe('connected');
    return t;
  }

  it('revokes before it wipes', async () => {
    const t = await connected();
    const logout = t.auth.logout.bind(t.auth);
    t.auth.logout = async () => {
      t.order.push('logout');
      await logout();
    };
    await t.session.leave();
    expect(t.order.slice(-2)).toEqual(['logout', 'wipe']);
  });

  it('revokes, wipes, and only then asks the app to leave', async () => {
    const t = await connected();
    t.wipeStores.mockImplementation(async () => {
      t.podMode.log.push('wipe');
      return 'wiped';
    });
    await t.session.leave();
    expect(t.auth.calls).toEqual(['restore', 'logout', 'dispose']);
    expect(t.podMode.log).toEqual(['wipe', 'left']);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
    expect(t.session.getFetch()).toBeNull();
    expect(t.marker.value).toBeNull();
  });

  it('leaves the marker for the rebuilt window to show the answer', async () => {
    const t = await connected();
    let markerAtLeave: unknown = 'unset';
    const original = t.podMode.leave;
    t.podMode.leave = async () => {
      markerAtLeave = t.marker.value;
      return original();
    };
    await t.session.leave();
    expect(markerAtLeave).toBe('done');
  });

  it('still wipes and leaves when revocation fails, and says so as its own state', async () => {
    const t = await connected({ auth: fakeAuth({ restored: WEBID, logoutError: new Error('network') }) });
    await t.session.leave();
    expect(t.wipeStores).toHaveBeenCalledTimes(1);
    expect(t.podMode.log).toContain('left');
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
  });

  it('records a failed revocation for the rebuilt window', async () => {
    const t = await connected({ auth: fakeAuth({ restored: WEBID, logoutError: new Error('network') }) });
    let markerAtLeave: unknown = 'unset';
    const original = t.podMode.leave;
    t.podMode.leave = async () => {
      markerAtLeave = t.marker.value;
      return original();
    };
    await t.session.leave();
    expect(markerAtLeave).toBe('done-revocation-failed');
  });

  it('does not leave pod mode when the wipe fails, and says so', async () => {
    const t = await connected({
      wipe: () => {
        throw new Error('disk');
      },
    });
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.podMode.log).not.toContain('left');
    expect(t.session.getFetch()).toBeNull();
  });

  it('treats a blocked delete as unfinished: rebuilds the window and finishes there', async () => {
    const t = await connected({ wipe: (call) => (call === 0 ? 'deferred' : 'wiped') });
    await t.session.leave();
    expect(t.podMode.log).toEqual(['reload']);
    expect(t.marker.value).toBe('leave');
    expect(t.session.getState()).toEqual({ kind: 'leaving', step: 'reloading' });
    expect(t.podMode.log).not.toContain('left');
  });

  it('remembers a failed revocation across the rebuild', async () => {
    const t = await connected({
      auth: fakeAuth({ restored: WEBID, logoutError: new Error('x') }),
      wipe: () => 'deferred',
    });
    await t.session.leave();
    expect(t.marker.value).toBe('leave-revocation-failed');
  });

  it('reports request-failed when the window cannot be rebuilt', async () => {
    const t = await connected({ wipe: () => 'deferred' });
    t.podMode.requestReload = async () => {
      throw new Error('x');
    };
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' });
    expect(t.marker.value).toBeNull();
  });

  it('finishes a disconnect in the rebuilt window before pod-auth opens anything', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, marker: 'leave' });
    await t.session.start();
    expect(t.order).toEqual(['wipe']);
    expect(t.createAuth).not.toHaveBeenCalled();
    expect(t.podMode.log).toEqual(['left']);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
  });

  it('finishes with the revocation-failed answer when that is what was recorded', async () => {
    const t = setup({ podWindow: true, marker: 'leave-revocation-failed' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
  });

  it('finishes a recorded disconnect even when the browser cannot run pod-auth', async () => {
    const t = setup({ podWindow: true, marker: 'leave', selfTest: async () => ({ ok: false, reason: 'web-locks-missing' }) });
    await t.session.start();
    expect(t.podMode.log).toContain('left');
  });

  it('reports wipe-failed in the rebuilt window when the delete is still not done', async () => {
    const t = setup({ podWindow: true, marker: 'leave', wipe: () => 'deferred' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.podMode.log).not.toContain('left');
    // Kept until the delete is confirmed, so a quit in between does not lose it.
    expect(t.marker.value).toBe('leave');
  });

  it('reports request-failed when the app will not leave, and keeps nothing recorded', async () => {
    const t = await connected({ leaveFails: true });
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' });
    expect(t.marker.value).toBeNull();
  });

  it.each([
    ['an error', () => setup({ podWindow: true, auth: fakeAuth({ restoreError: new Error('x') }) })],
    ['a disconnected pod window', () => setup({ podWindow: true })],
    ['an unsupported pod window', () => setup({ podWindow: true, selfTest: async () => ({ ok: false, reason: 'web-locks-missing' }) })],
    ['a window that failed the policy check', () => setup({ podWindow: true, shell: 'policy-not-applied' })],
  ])('works from %s: wipes locally and leaves', async (_name, make) => {
    const t = make();
    await t.session.start();
    await t.session.leave();
    expect(t.wipeStores).toHaveBeenCalled();
    expect(t.podMode.log).toContain('left');
  });

  it('works while a sign-in is running: aborts it, then wipes and leaves', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    await t.session.leave();
    await started;
    expect(t.podMode.log).toContain('left');
    expect(t.session.getFetch()).toBeNull();
  });

  it('wipes even in an ordinary window, without asking the app to leave', async () => {
    const t = setup();
    await t.session.leave();
    expect(t.wipeStores).toHaveBeenCalled();
    expect(t.podMode.log).toEqual([]);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
  });

  /** A pod window whose sign-in failed: nothing answers at the address as a provider would. */
  async function failed(options: Parameters<typeof setup>[0] = {}) {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, ...options });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(new Error('no provider here'));
    return t;
  }

  // Disconnect used to stay on "Disconnecting" for good: the failed attempt's delete was still
  // queued, and a browser answers a second delete of the same database with no event at all.
  it.each([
    ['the provider was told', undefined, 'leave'],
    ['the provider could not be told', new Error('network'), 'leave-revocation-failed'],
  ] as const)('after a failed sign-in whose wipe is only queued, rebuilds the window instead of asking for the wipe again (%s)', async (_, logoutError, handedOver) => {
    const t = await failed({ auth: fakeAuth({ logoutError }), wipe: (call) => (call === 0 ? 'wiped' : call === 1 ? 'deferred' : new Promise<never>(() => {})) });
    await t.signIn();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'sign-in-failed' });
    await t.session.leave();
    expect(t.podMode.log).toContain('reload');
    expect(t.podMode.log).not.toContain('left');
    expect(t.marker.value).toBe(handedOver);
  });

  // The failed sign-in removed the stored sign-in, so the disconnect found nothing to revoke, called
  // that a success and said "Disconnected" with no word about the provider.
  it('still says that the provider could not be told when that failed after a failed sign-in, and says it once', async () => {
    const t = await failed({ auth: fakeAuth({ logoutError: new Error('network') }) });
    await t.signIn();
    t.auth.logout = async () => undefined;
    expect(t.marker.value).toBeNull();
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
  });

  it.each([
    ['a restart', null],
    ['a wipe that was owed', 'wipe'],
    ['the rebuild of a disconnect', 'leave'],
  ] as const)('remembers in the next window that the provider was not told: after %s', async (_, marker) => {
    const t = setup({ podWindow: true, issuer: ISSUER, marker, providerNotTold: memoryFlag(true) });
    await t.session.start();
    if (marker !== 'leave') await t.session.leave();
    expect(t.podMode.log).toContain('left');
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
    expect(t.providerNotTold.value).toBe(false);
  });

  it('forgets it once the window after a disconnect has said so', async () => {
    const t = setup({ marker: 'done-revocation-failed', providerNotTold: memoryFlag(true) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
    expect(t.providerNotTold.value).toBe(false);
  });

  it('keeps it while a disconnect only leads to another address, where nobody is told', async () => {
    const providerNotTold = memoryFlag(true);
    const t = setup({ podWindow: true, issuer: ISSUER, providerNotTold });
    await t.session.start();
    await t.session.connect('https://other.example');
    expect(t.podMode.log).toContain('left');
    const after = setup({ marker: 'done-revocation-failed', next: { kind: 'issuer', issuer: 'https://other.example' }, providerNotTold });
    await after.session.start();
    expect(after.podMode.entered).toEqual(['https://other.example']);
    expect(providerNotTold.value).toBe(true);
  });

  it('keeps it when the app will not leave, so the next disconnect says it', async () => {
    const t = await connected({ auth: fakeAuth({ restored: WEBID, logoutError: new Error('network') }), leaveFails: true });
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' });
    expect(t.providerNotTold.value).toBe(true);
  });

  it('keeps the wipe owed when the window cannot be rebuilt after a failed sign-in', async () => {
    const t = await failed({ wipe: (call) => (call === 0 ? 'wiped' : 'deferred') });
    await t.signIn();
    t.podMode.requestReload = async () => {
      throw new Error('no window');
    };
    await t.session.leave();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' });
    expect(t.marker.value).toBe('wipe');
  });

  it('pressed while a failed sign-in is still being cleared away, it is the disconnect that the next window finishes', async () => {
    let finish: (outcome: WipeOutcome) => void = () => undefined;
    const t = await failed({
      wipe: (call) => (call === 0 ? 'wiped' : call === 1 ? new Promise((resolve) => (finish = resolve)) : 'deferred'),
    });
    await vi.waitFor(() => expect(t.wipeStores).toHaveBeenCalledTimes(2));
    const left = t.session.leave();
    finish('deferred');
    await left;
    expect(t.marker.value).toBe('leave');
    expect(t.podMode.log).toContain('reload');
  });

  it('does not wait for ever for a provider that never answers the sign-out: wipes, leaves, and says so', async () => {
    const t = await connected();
    t.auth.logout = () => new Promise<never>(() => {});
    vi.useFakeTimers();
    try {
      const left = t.session.leave();
      await vi.advanceTimersByTimeAsync(60_000);
      await left;
    } finally {
      vi.useRealTimers();
    }
    expect(t.wipeStores).toHaveBeenCalledTimes(1);
    expect(t.podMode.log).toContain('left');
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
  });

  it('runs one disconnect at a time', async () => {
    const t = await connected();
    await Promise.all([t.session.leave(), t.session.leave()]);
    expect(t.wipeStores).toHaveBeenCalledTimes(1);
  });
});

describe('after a rebuild the answer is still shown', () => {
  it('shows "disconnected" once from the recorded marker', async () => {
    const t = setup({ marker: 'done' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'disconnected' });
    expect(t.marker.value).toBeNull();
  });

  it('shows "signed out locally" once from the recorded marker', async () => {
    const t = setup({ marker: 'done-revocation-failed' });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'signed-out-locally' });
    expect(t.marker.value).toBeNull();
  });
});

describe('start', () => {
  it('is idempotent', async () => {
    const selfTest = vi.fn(async () => ({ ok: true }) as const);
    const t = setup({ selfTest });
    await Promise.all([t.session.start(), t.session.start()]);
    await t.session.start();
    expect(selfTest).toHaveBeenCalledTimes(1);
  });

  it('is unsupported when the self-test fails or throws, and never touches pod-auth', async () => {
    for (const selfTest of [
      async () => ({ ok: false, reason: 'key-not-persistable' }) as const,
      async () => {
        throw new Error('x');
      },
    ]) {
      const t = setup({ podWindow: true, selfTest });
      await t.session.start();
      expect(t.session.getState()).toEqual({ kind: 'unsupported', reason: 'key-not-persistable' });
      expect(t.createAuth).not.toHaveBeenCalled();
    }
  });

  it('does nothing in an ordinary window', async () => {
    const t = setup();
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'disconnected' });
    expect(t.createAuth).not.toHaveBeenCalled();
  });
});

describe('subscribe', () => {
  it('stops notifying after unsubscribe and survives a throwing subscriber', async () => {
    const t = setup();
    const seen: string[] = [];
    t.session.subscribe(() => {
      throw new Error('bad subscriber');
    });
    const off = t.session.subscribe((s) => seen.push(s.kind));
    await t.session.connect(ISSUER);
    off();
    await t.session.leave();
    expect(seen).toEqual(['connecting']);
  });
});

describe('localStorageMarker', () => {
  function memory() {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
  }

  it('round-trips closed values and clears with null', () => {
    const store = memory();
    const marker = localStorageMarker(store);
    expect(marker.get()).toBeNull();
    marker.set('leave-revocation-failed');
    expect(marker.get()).toBe('leave-revocation-failed');
    marker.set(null);
    expect(marker.get()).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it('ignores any value outside the closed set', () => {
    const store = memory();
    store.data.set('artcraft.podSession.marker', 'https://evil.example');
    expect(localStorageMarker(store).get()).toBeNull();
  });

  it('survives storage that throws', () => {
    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const marker = localStorageMarker(throwing);
    expect(marker.get()).toBeNull();
    expect(() => marker.set('wipe')).not.toThrow();
    expect(() => marker.set(null)).not.toThrow();
  });
});

const OTHER = 'https://pod.example';
const PROFILE = 'https://pod.example/alice/profile/card#me';
const refusal = (reason: ConstructorParameters<typeof StorageOriginRefused>[0], origin = OTHER) =>
  Object.assign(new Error('pod-auth could not read it'), { name: 'InjectedFetchError', cause: new StorageOriginRefused(reason, origin) });

describe('a WebID or a provider address', () => {
  it('asks the app about the origin of a typed WebID and remembers only what was typed', async () => {
    const t = setup();
    await t.session.connect(` ${PROFILE} `);
    expect(t.podMode.entered).toEqual([OTHER]);
    expect(t.pending.value).toEqual({ hint: { kind: 'webid', webId: PROFILE } });
    expect(t.session.getState()).toEqual({ kind: 'connecting', issuer: OTHER });
    expect(t.createAuth).not.toHaveBeenCalled();
  });

  it.each(['https://pod.example/card?x=1', 'https://u:p@pod.example/card#me', 'http://pod.example/card#me', 'ftp://pod.example/card'])('refuses %j', async (input) => {
    const t = setup();
    await t.session.connect(input);
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-issuer' });
    expect(t.podMode.entered).toEqual([]);
    expect(t.pending.value).toBeNull();
  });

  it('forgets what was typed when the person declines or the app fails', async () => {
    for (const answer of ['declined', 'throws'] as const) {
      const t = setup({ answer });
      await t.session.connect(PROFILE);
      expect(t.pending.value).toBeNull();
    }
  });

  it('after the rebuild signs in with it as the hint', async () => {
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, pending: { hint: { kind: 'webid', webId: PROFILE } } });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.auth.loginHints).toEqual([{ webId: PROFILE }]);
    t.auth.finish('https://pod.example/alice/profile/card#me');
    await started;
    expect(t.session.getState().kind).toBe('connected');
    expect(t.pending.value).toBeNull();
  });

  it('hands pod-auth the gate in explain-first mode and nothing else changes for it', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, listed: [ISSUER] });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    const options = t.createAuth.mock.calls[0]?.[0];
    expect(typeof options?.fetch).toBe('function');
    // An unlisted origin is refused at once, without opening the dialog.
    await expect(options!.fetch!(`${OTHER}/profile`)).rejects.toMatchObject({ reason: 'needs-approval', origin: OTHER });
    expect(t.podMode.requested).toEqual([]);
    t.auth.finish(WEBID);
    await started;
  });

  it('passes no fetch where there is no gate (only the hold on the browser)', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.createAuth.mock.calls[0]?.[0]?.fetch).toBeUndefined();
    t.auth.finish(WEBID);
    await started;
  });

  it('ignores a pending hint that names another origin, or a record that was not approved now', async () => {
    const other = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, pending: { hint: { kind: 'webid', webId: PROFILE } }, auth: fakeAuth({ restored: WEBID }) });
    await other.session.start();
    expect(other.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    expect(other.pending.value).toBeNull();
    const stale = setup({ podWindow: true, issuer: ISSUER, pending: { hint: { kind: 'issuer', issuer: ISSUER } }, auth: fakeAuth({ restored: WEBID }) });
    await stale.session.start();
    expect(stale.session.getState().kind).toBe('connected');
    expect(stale.pending.value).toBeNull();
  });

  it('spends the pending hint as the sign-in starts, and a cancel or a leave leaves none', async () => {
    for (const end of ['cancel', 'leave'] as const) {
      const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
      await t.session.start();
      expect(t.pending.value).toBeNull();
      await t.session[end]();
      await t.signIn();
      expect(t.pending.value).toBeNull();
    }
  });
});

describe('an origin that needs approval', () => {
  const IDP = 'https://id.example';
  const NEEDS = { kind: 'needs-approval', origin: IDP, phase: 'sign-in', purpose: 'sign-in', webId: PROFILE } as const;
  /** A sign-in that met an unlisted address. `hold`: the app's dialog stays open. */
  async function waiting(options: Parameters<typeof setup>[0] & { hold?: boolean } = {}) {
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, listed: [OTHER], pending: { hint: { kind: 'webid', webId: PROFILE } }, ...options });
    if (options.hold) {
      t.podMode.admission!.request = async (origin, purpose) => {
        t.podMode.requested.push(origin);
        t.podMode.purposes.push(purpose);
        return new Promise(() => undefined);
      };
    }
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(refusal('needs-approval', IDP));
    await t.signIn();
    await vi.waitFor(() => expect(t.podMode.requested).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return t;
  }

  it('during a sign-in opens the app dialog once, after a scrub, keeping only the hint and the origin', async () => {
    const t = await waiting({ hold: true });
    // The profile is on pod.example; the address pod-auth needs next is a different one, so the
    // dialog is for a sign-in provider the profile named.
    expect(t.session.getState()).toEqual({ ...NEEDS, wait: 'asking' });
    expect(t.pending.value).toEqual({ hint: { kind: 'webid', webId: PROFILE }, origin: IDP, purpose: 'sign-in' });
    expect(t.podMode.purposes).toEqual(['sign-in']);
    expect(t.auth.calls).toContain('logout');
    expect(t.session.getFetch()).toBeNull();
    // A press while the dialog is open asks nothing more.
    await t.session.approveOrigin();
    expect(t.podMode.requested).toEqual([IDP]);
  });

  it('a disconnect during the dialog keeps its own answer', async () => {
    let answer: (value: 'requested') => void = () => undefined;
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, listed: [OTHER], pending: { hint: { kind: 'webid', webId: PROFILE } } });
    t.podMode.admission!.request = () => new Promise((resolve) => (answer = resolve));
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(refusal('needs-approval', IDP));
    await t.signIn();
    await t.session.leave();
    const left = t.session.getState();
    answer('requested');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.session.getState()).toEqual(left);
  });

  it('the window rebuilt after the approval goes on with what was typed', async () => {
    const t = setup({
      podWindow: true,
      issuer: OTHER, // the profile's own origin: what pod mode was entered for
      fresh: 'https://id.example', // the provider the profile named, which the person then allowed
      listed: [OTHER, 'https://id.example'],
      pending: { hint: { kind: 'webid', webId: PROFILE }, origin: 'https://id.example', purpose: 'sign-in' },
    });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.auth.loginHints).toEqual([{ webId: PROFILE }]);
    expect(t.session.getState()).toEqual({ kind: 'signing-in', issuer: OTHER });
    t.auth.finish(PROFILE);
    await started;
    expect(t.session.getState().kind).toBe('connected');
  });

  it('a grant for an origin the window does not list, or that is not the pending one, starts nothing', async () => {
    const unlisted = setup({
      podWindow: true,
      issuer: OTHER,
      fresh: 'https://id.example',
      listed: [OTHER],
      pending: { hint: { kind: 'webid', webId: PROFILE }, origin: 'https://id.example', purpose: 'sign-in' },
      auth: fakeAuth({ restored: WEBID }),
    });
    await unlisted.session.start();
    expect(unlisted.session.getState().kind).toBe('connected');
    expect(unlisted.pending.value).toBeNull();
    const wrong = setup({
      podWindow: true,
      issuer: OTHER,
      fresh: OTHER,
      listed: [OTHER, 'https://id.example'],
      pending: { hint: { kind: 'webid', webId: PROFILE }, origin: 'https://id.example', purpose: 'sign-in' },
      auth: fakeAuth({ restored: WEBID }),
    });
    await wrong.session.start();
    expect(wrong.session.getState().kind).toBe('connected');
  });

  it('signs in with the hint it read before it spent the grant, not what page storage says afterwards', async () => {
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, listed: [OTHER], pending: { hint: { kind: 'webid', webId: PROFILE } } });
    const consume = t.podMode.consumeFresh;
    t.podMode.consumeFresh = async () => {
      t.pending.value = { hint: { kind: 'issuer', issuer: 'https://login-example.net' } };
      return consume();
    };
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    expect(t.auth.loginHints).toEqual([{ webId: PROFILE }]);
    t.auth.finish(PROFILE);
    await t.signIn();
  });

  it('a declined answer ends in origin-declined and forgets what was typed', async () => {
    const t = await waiting({ addAnswer: 'declined' });
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'origin-declined' });
    expect(t.pending.value).toBeNull();
  });

  it.each([
    ['too-fast', 'too-fast'],
    ['busy', 'busy'],
    ['cooling_down', 'busy'],
  ] as const)('%s changes nothing: Allow is offered again with the same address and the hint is kept', async (word, wait) => {
    const t = await waiting({ addAnswer: word === 'too-fast' ? 'too-fast' : new Error(word) });
    // It does not ask again on its own.
    expect(t.podMode.requested).toHaveLength(1);
    expect(t.session.getState()).toEqual({ ...NEEDS, wait });
    expect(t.pending.value).toEqual({ hint: { kind: 'webid', webId: PROFILE }, origin: IDP, purpose: 'sign-in' });
    // The next press goes through once the app is ready.
    t.podMode.addAnswer = 'requested';
    await t.session.approveOrigin();
    expect(t.podMode.requested).toEqual(['https://id.example', 'https://id.example']);
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'request-failed' }); // the surviving window; a rebuilt one resumes
  });

  it('a restore that needs an origin can also be retried after a too-fast answer', async () => {
    const auth = fakeAuth({ restoreError: refusal('needs-approval', OTHER) });
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], addAnswer: 'too-fast', auth });
    await t.session.start();
    await t.session.approveOrigin();
    expect(t.session.getState()).toEqual({ kind: 'needs-approval', origin: OTHER, phase: 'restore', purpose: 'storage', wait: 'too-fast' });
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it.each([
    ['refused_origin', 'origin-declined'],
    ['too_many_prompts', 'origin-limit'],
    ['too_many_origins', 'origin-limit'],
    ['unexpected_word', 'request-failed'],
  ] as const)('an app error %s ends in %s', async (word, error) => {
    const t = await waiting({ addAnswer: new Error(word) });
    expect(t.session.getState()).toEqual({ kind: 'error', error });
    expect(t.pending.value).toBeNull();
  });

  it('approveOrigin does nothing outside needs-approval', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth: fakeAuth({ restored: WEBID }) });
    await t.session.start();
    await t.session.approveOrigin();
    expect(t.podMode.requested).toEqual([]);
    expect(t.session.getState().kind).toBe('connected');
  });

  it('a restore that needs an origin keeps the stored session: no wipe, no logout, no revocation', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth: fakeAuth({ restoreError: refusal('needs-approval', OTHER) }) });
    await t.session.start();
    // Nobody asked for a restore, so no dialog opens until the person presses Allow.
    expect(t.podMode.requested).toEqual([]);
    expect(t.session.getState()).toEqual({ kind: 'needs-approval', origin: OTHER, phase: 'restore', purpose: 'storage' });
    expect(t.wipeStores).not.toHaveBeenCalled();
    expect(t.auth.calls).not.toContain('logout');
    expect(t.pending.value).toBeNull();
  });

  it('allowing a restore origin asks the app, and a window that survives restores again', async () => {
    const auth = fakeAuth({ restoreError: refusal('needs-approval', OTHER) });
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth });
    await t.session.start();
    await t.session.approveOrigin();
    expect(t.podMode.requested).toEqual([OTHER]);
    expect(auth.calls.filter((c) => c === 'restore')).toHaveLength(2);
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it.each([
    ['declined', 'origin-declined'],
    ['limit', 'origin-limit'],
    ['unavailable', 'restore-failed'],
  ] as const)('a restore refused as %s is %s and wipes nothing', async (reason, error) => {
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth: fakeAuth({ restoreError: refusal(reason) }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error });
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it('a declined restore origin can be retried, or the person can leave', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth: fakeAuth({ restoreError: refusal('declined') }) });
    await t.session.start();
    await t.session.retry();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'origin-declined' });
    expect(t.auth.calls.filter((c) => c === 'restore')).toHaveLength(2);
    await t.session.leave();
    expect(t.podMode.log).toContain('left');
  });

  it('retry only applies to errors that left the stored session alone', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, shell: 'window-not-clean' });
    await t.session.start();
    await t.session.retry();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'window-not-clean' });
  });

  it('a refusal during sign-in that is final is reported as such and forgets the hint', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(refusal('declined'));
    await started;
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'origin-declined' });
    expect(t.pending.value).toBeNull();
  });
});

describe('a response pod-auth cannot accept', () => {
  const invalid = () => Object.assign(new Error('invalid injected response'), { name: 'InvalidInjectedResponseError' });

  it('is a plain failure during sign-in, however it is wrapped', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(Object.assign(new Error('wrapped'), { cause: invalid() }));
    await started;
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-response' });
    expect(t.pending.value).toBeNull();
    expect(t.auth.calls).toContain('logout');
  });

  it('is a plain failure on restore and wipes nothing', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restoreError: invalid() }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-response' });
    expect(t.wipeStores).not.toHaveBeenCalled();
  });
});

describe('the purpose the page names', () => {
  async function refused(origin: string, hint: PendingSignIn['hint'], recorded = OTHER) {
    const t = setup({ podWindow: true, issuer: recorded, fresh: recorded, listed: [recorded], pending: { hint }, addAnswer: 'too-fast' });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(refusal('needs-approval', origin));
    await started;
    return t.session.getState();
  }

  it('is app-identity for the host of the Client Identifier Document, whatever was typed', async () => {
    const host = new URL(CONFIG.clientId).origin;
    expect(await refused(host, { kind: 'webid', webId: PROFILE })).toMatchObject({ purpose: 'app-identity' });
    expect(await refused(host, { kind: 'issuer', issuer: ISSUER }, ISSUER)).toMatchObject({ purpose: 'app-identity' });
  });

  it('is sign-in for another address while a WebID is signed in with, profile for another address while a provider is', async () => {
    expect(await refused('https://id.example', { kind: 'webid', webId: PROFILE })).toMatchObject({ purpose: 'sign-in' });
    expect(await refused(OTHER, { kind: 'issuer', issuer: ISSUER }, ISSUER)).toMatchObject({ purpose: 'profile' });
  });
});

describe('opening the browser', () => {
  /** A sign-in whose pod-auth is about to open `url`; the app's dialogs named `signInAt`. */
  async function atTheBrowser(url: string, signInAt: string[] = [OTHER]) {
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, signInAt, listed: [OTHER], pending: { hint: { kind: 'webid', webId: PROFILE } } });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    const options = t.createAuth.mock.calls[0]![0]!;
    let opened = false;
    const gate = options.confirmOpen!(url).then(() => void (opened = true));
    return { t, started, gate, options, opened: () => opened };
  }

  it.each([
    ['the address the person typed', `${OTHER}/authorize?state=secret`, [OTHER]],
    ['a provider they allowed as the place they sign in', 'https://id.example/authorize?state=secret', [OTHER, 'https://id.example']],
  ])('opens at once at %s, with no question on the page', async (_name, url, signInAt) => {
    const { t, started, gate, opened } = await atTheBrowser(url, signInAt);
    await gate;
    expect(opened()).toBe(true);
    expect(t.states.some((s) => s.kind === 'confirm-provider')).toBe(false);
    expect(t.session.getState()).toEqual({ kind: 'signing-in', issuer: OTHER, provider: new URL(url).origin });
    expect(JSON.stringify(t.states)).not.toContain('secret');
    t.auth.finish(PROFILE);
    await started;
  });

  it.each([
    ['the host of a dialog that did not speak of signing in', 'https://id.example/authorize', []],
    ['another port of the approved host', `${OTHER}:8443/authorize`, [OTHER]],
    ['a host that only starts with the approved one', `${OTHER}.evil.example/authorize`, [OTHER]],
    ['a host hidden behind the approved one', `${OTHER}@evil.example/authorize`, [OTHER]],
  ])('asks on the page first for %s', async (_name, url, signInAt) => {
    const { t, started, gate, opened } = await atTheBrowser(url, signInAt);
    await Promise.resolve();
    expect(opened()).toBe(false);
    expect(t.session.getState()).toMatchObject({ kind: 'confirm-provider', provider: new URL(url).origin });
    t.session.cancel();
    await expect(gate).rejects.toBeDefined();
    await started;
  });

  it('opens once per attempt, and never for a restore or an attempt that is over', async () => {
    const { t, started, gate, options } = await atTheBrowser(`${OTHER}/authorize`);
    await gate;
    await expect(options.confirmOpen!(`${OTHER}/authorize`)).rejects.toBeDefined();
    t.auth.finish(PROFILE);
    await started;
    await expect(options.confirmOpen!(`${OTHER}/authorize`)).rejects.toBeDefined();
    expect(t.session.getState().kind).toBe('connected');
    const restored = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }) });
    await restored.session.start();
    await expect(restored.createAuth.mock.calls[0]![0]!.confirmOpen!(`${ISSUER}/authorize`)).rejects.toBeDefined();
  });

  it('takes the approved places from the app, whatever page storage claims', async () => {
    const planted = { hint: { kind: 'webid', webId: PROFILE }, purpose: 'sign-in', signInAt: ['https://evil.example'] } as PendingSignIn;
    const t = setup({ podWindow: true, issuer: OTHER, fresh: OTHER, listed: [OTHER], pending: planted });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    void t.createAuth.mock.calls[0]![0]!.confirmOpen!('https://evil.example/authorize').catch(() => undefined);
    expect(t.session.getState()).toMatchObject({ kind: 'confirm-provider', provider: 'https://evil.example' });
    t.session.cancel();
    await t.signIn();
  });

  it('shows the provider the address is at, apart from the profile, and opens nothing until the click', async () => {
    const { t, started, gate, opened } = await atTheBrowser('https://login-example.net/authorize?client_id=x&state=secret');
    expect(t.session.getState()).toEqual({ kind: 'confirm-provider', provider: 'https://login-example.net', webId: PROFILE });
    expect(JSON.stringify(t.session.getState())).not.toContain('secret');
    await Promise.resolve();
    expect(opened()).toBe(false);
    t.session.openBrowser();
    await gate;
    expect(opened()).toBe(true);
    expect(t.session.getState()).toEqual({ kind: 'signing-in', issuer: OTHER, provider: 'https://login-example.net' });
    t.auth.finish(PROFILE);
    await started;
    expect(t.session.getState().kind).toBe('connected');
  });

  it('cancel before the click stops the sign-in without opening anything', async () => {
    const { t, started, gate, opened } = await atTheBrowser('https://login.example/authorize');
    t.session.cancel();
    await expect(gate).rejects.toBeDefined();
    t.auth.fail(new Error('aborted'));
    await started;
    expect(opened()).toBe(false);
    expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'cancelled' });
    expect(t.pending.value).toBeNull();
  });

  it.each(['not a url', 'http://login.example/authorize', 'https://foo.local/x', 'https://login.example:0/x'])('refuses to open %j: no origin the app would allow', async (url) => {
    const { t, started, gate } = await atTheBrowser(url);
    await expect(gate).rejects.toBeDefined();
    expect(t.session.getState().kind).not.toBe('confirm-provider');
    t.auth.fail(new Error('refused'));
    await started;
  });

  it('openBrowser does nothing outside confirm-provider', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    t.session.openBrowser();
    expect(t.session.getState().kind).toBe('signing-in');
  });
});

describe('a typed address the app answers too fast', () => {
  it('is a too-fast error, not a decline, and forgets what was typed', async () => {
    const t = setup({ answer: 'too-fast' });
    await t.session.connect(PROFILE);
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'approval-too-fast' });
    expect(t.pending.value).toBeNull();
  });
});

describe('signing in again in a pod window', () => {
  /** A pod window whose restored session the gate has just ended (a background read's refresh failed). */
  async function ended(options: Parameters<typeof setup>[0] = {}) {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }), ...options });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    const options_ = t.createAuth.mock.calls.at(-1)![0] as { authorizeSignIn?: () => void };
    expect(() => options_.authorizeSignIn!()).toThrow();
    return t;
  }

  it('is offered once the gate has ended the session, and asks the app only on the click', async () => {
    const t = await ended();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'session-ended' });
    expect(t.session.canSignInAgain()).toBe(true);
    expect(t.podMode.log).not.toContain('sign-in-again');
    await t.session.signInAgain();
    expect(t.podMode.log).toContain('sign-in-again');
    // The rebuilt window signs in from this hint, at the recorded issuer only.
    expect(t.pending.value).toEqual({ hint: { kind: 'issuer', issuer: ISSUER } });
    expect(t.session.getState()).toEqual({ kind: 'connecting', issuer: ISSUER });
    // Nothing is built, wiped or opened by the request itself.
    expect(t.auth.calls).not.toContain('login');
    expect(t.wipeStores).not.toHaveBeenCalled();
  });

  it('is offered in the last state a subscriber is told about when the start settles, without a later change', async () => {
    for (const auth of [fakeAuth(), fakeAuth({ restoreError: new Error('boom') })]) {
      const t = setup({ podWindow: true, issuer: ISSUER, auth });
      // What a view rendering on each notification would read, as the app's views do.
      const seen: boolean[] = [];
      t.session.subscribe(() => seen.push(t.session.canSignInAgain()));
      await t.session.start();
      expect(seen.at(-1)).toBe(true);
    }
  });

  it('is offered in a pod window with nothing to restore, and Try again leads back to it', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restoreError: new Error('boom') }) });
    await t.session.start();
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'restore-failed' });
    expect(t.session.canSignInAgain()).toBe(true);
    const nothing = setup({ podWindow: true, issuer: ISSUER });
    await nothing.session.start();
    expect(nothing.session.getState()).toEqual({ kind: 'disconnected' });
    expect(nothing.session.canSignInAgain()).toBe(true);
  });

  it('the allowed request leads, in the rebuilt window, to a sign-in at that address', async () => {
    const t = await ended();
    await t.session.signInAgain();
    // The rebuilt window: the shell's one-shot grant for the recorded issuer, the same page storage.
    const podMode = fakePodMode({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    const auth = fakeAuth();
    const nextSignIn = trackSignIn();
    const next = createPodSession({ config: CONFIG, createAuth: () => auth, wipeStores: async () => 'wiped', podMode, marker: memoryMarker(), pending: t.pending, signedIn: t.signedIn, onSignIn: nextSignIn.onSignIn, selfTest: async () => ({ ok: true }) });
    await next.start();
    await vi.waitFor(() => expect(auth.calls).toContain('login'));
    expect(auth.loginHints).toEqual([{ issuer: ISSUER }]);
    auth.finish(WEBID);
    await nextSignIn.done();
    expect(next.getState()).toEqual({ kind: 'connected', webId: WEBID });
  });

  it('asks pod-auth the way the person signed in last time when that was for this address', async () => {
    const t = await ended({ issuer: 'https://pod.example', signedIn: { kind: 'webid', webId: WEBID } });
    await t.session.signInAgain();
    expect(t.pending.value).toEqual({ hint: { kind: 'webid', webId: WEBID } });
    // A remembered hint for another address is not used: the grant can only be for the recorded issuer.
    const other = await ended({ signedIn: { kind: 'webid', webId: WEBID } });
    await other.session.signInAgain();
    expect(other.pending.value).toEqual({ hint: { kind: 'issuer', issuer: ISSUER } });
  });

  it.each([
    ['declined', { kind: 'disconnected', outcome: 'declined' }],
    ['too-fast', { kind: 'error', error: 'approval-too-fast' }],
    ['busy', { kind: 'error', error: 'sign-in-again-wait' }],
    ['cooling_down', { kind: 'error', error: 'sign-in-again-wait' }],
    ['too_many_prompts', { kind: 'error', error: 'sign-in-again-limit' }],
  ] as const)('an app answer of %s leaves no hint behind and says so', async (againAnswer, expected) => {
    const t = await ended({ againAnswer });
    await t.session.signInAgain();
    expect(t.session.getState()).toEqual(expected);
    expect(t.pending.value).toBeNull();
    expect(t.session.canSignInAgain()).toBe(againAnswer !== 'too_many_prompts');
  });

  it('is not offered without a shell, without a recorded issuer, outside pod mode, while connected or after a refused address', async () => {
    const noShell = await ended({ againAvailable: false });
    expect(noShell.session.canSignInAgain()).toBe(false);
    await noShell.session.signInAgain();
    expect(noShell.session.getState()).toEqual({ kind: 'error', error: 'session-ended' });
    const noIssuer = setup({ podWindow: true, issuer: null });
    await noIssuer.session.start();
    expect(noIssuer.session.canSignInAgain()).toBe(false);
    const ordinary = setup();
    await ordinary.session.start();
    expect(ordinary.session.canSignInAgain()).toBe(false);
    const connected = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }) });
    await connected.session.start();
    expect(connected.session.canSignInAgain()).toBe(false);
    await connected.session.signInAgain();
    expect(connected.podMode.log).not.toContain('sign-in-again');
    const refused = setup({ podWindow: true, issuer: ISSUER, listed: [ISSUER], auth: fakeAuth({ restoreError: refusal('declined') }) });
    await refused.session.start();
    expect(refused.session.getState()).toEqual({ kind: 'error', error: 'origin-declined' });
    expect(refused.session.canSignInAgain()).toBe(false);
  });

  it('is not offered before the window has finished starting', () => {
    const t = setup({ podWindow: true, issuer: ISSUER });
    expect(t.session.getState()).toEqual({ kind: 'disconnected' });
    expect(t.session.canSignInAgain()).toBe(false);
  });

  it('remembers what the person typed for a successful sign-in, and forgets it on leaving', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    const done = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID);
    await done;
    expect(t.signedIn.value).toEqual({ kind: 'issuer', issuer: ISSUER });
    await t.session.leave();
    expect(t.signedIn.value).toBeNull();
  });
});

describe('another address after one that did not work', () => {
  const RIGHT = 'https://right.example';
  /** A pod window for an address where the sign-in failed. */
  async function wrong(options: Parameters<typeof setup>[0] = {}) {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, ...options });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(new Error('no provider here'));
    await t.signIn();
    return t;
  }

  it('is taken in the same window, which first wipes and leaves pod mode for the old one', async () => {
    const t = await wrong();
    expect(t.session.canTryAnotherAddress()).toBe(true);
    const wipes = t.wipeStores.mock.calls.length;
    await t.session.connect('right.example');
    expect(t.wipeStores.mock.calls.length).toBeGreaterThan(wipes);
    expect(t.podMode.log).toContain('left');
    expect(t.next.value).toEqual({ kind: 'issuer', issuer: RIGHT });
    // A pod window never asks to swap its address.
    expect(t.podMode.entered).toEqual([]);
  });

  it('is asked about once in the ordinary window that follows, and not announced as a disconnect', async () => {
    const t = setup({ marker: 'done', next: { kind: 'issuer', issuer: RIGHT } });
    await t.session.start();
    await vi.waitFor(() => expect(t.podMode.entered).toEqual([RIGHT]));
    expect(t.pending.value).toEqual({ hint: { kind: 'issuer', issuer: RIGHT } });
    expect(t.states).not.toContainEqual({ kind: 'disconnected', outcome: 'disconnected' });
    expect([t.next.value, t.marker.value]).toEqual([null, null]);
  });

  // The address was lost with the question, in a window that then had nothing to press.
  it('is still known after a Cancel, or when ArtCraft has to wait before it asks, and forgotten by a disconnect', async () => {
    const t = setup({ marker: 'done', next: { kind: 'issuer', issuer: RIGHT } });
    t.podMode.requestEnter = async () => 'declined';
    await t.session.start();
    await vi.waitFor(() => expect(t.session.getState()).toEqual({ kind: 'disconnected', outcome: 'declined' }));
    expect(t.session.triedAddress()).toBe(RIGHT);
    t.podMode.requestEnter = () => Promise.reject('cooling_down');
    await t.session.connect('third.example');
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'approval-wait' });
    expect(t.session.triedAddress()).toBe('https://third.example');
    await t.session.leave();
    expect(t.session.triedAddress()).toBeNull();
  });

  it.each([
    ['no step of a disconnect was waiting', {}],
    ['this is a pod window', { podWindow: true, issuer: ISSUER }],
  ])('is dropped, and nothing is asked, when %s', async (_, options) => {
    const t = setup({ ...options, next: { kind: 'issuer', issuer: RIGHT } });
    await t.session.start();
    expect(t.podMode.entered).toEqual([]);
    expect(t.next.value).toBeNull();
  });

  it('waits for the wipe: when that fails nothing goes on to the new address', async () => {
    const t = await wrong({ wipe: (call) => (call < 2 ? 'wiped' : Promise.reject(new Error('disk'))) });
    await t.session.connect('right.example');
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'wipe-failed' });
    expect(t.podMode.log).not.toContain('left');
    expect(t.next.value).toBeNull();
  });

  it('the same address again signs in again in this window', async () => {
    const t = await wrong();
    await t.session.connect(ISSUER);
    expect(t.podMode.log).toContain('sign-in-again');
    expect(t.podMode.log).not.toContain('left');
  });

  it('something that is no address changes nothing, and the right one can still be typed', async () => {
    const t = await wrong();
    await t.session.connect('my pod');
    expect(t.session.getState()).toEqual({ kind: 'error', error: 'invalid-issuer' });
    expect(t.podMode.log).not.toContain('left');
    expect(t.session.canTryAnotherAddress()).toBe(true);
  });

  it('is not taken while connected', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, auth: fakeAuth({ restored: WEBID }) });
    await t.session.start();
    await t.session.connect('right.example');
    expect(t.session.getState().kind).toBe('connected');
    expect(t.podMode.log).toEqual([]);
  });
});

describe('the service of the last sign-in', () => {
  async function signedInWith(hint: SignInHint, opened: string) {
    const origin = new URL(hint.kind === 'webid' ? hint.webId : hint.issuer).origin;
    const t = setup({ podWindow: true, issuer: origin, fresh: origin, signInAt: [opened], pending: { hint } });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    await t.createAuth.mock.calls[0]![0]!.confirmOpen!(`${opened}/authorize`);
    t.auth.finish(WEBID);
    await t.signIn();
    expect(t.session.getState().kind).toBe('connected');
    return t;
  }

  it.each([
    ['a provider typed as such', { kind: 'issuer', issuer: ISSUER }, 'https://accounts.example', ISSUER],
    ['a WebID, which names the person', { kind: 'webid', webId: 'https://alice.example/card#me' }, ISSUER, ISSUER],
    ["a pod's own host, which names the person", { kind: 'issuer', issuer: 'https://alice.login.example' }, ISSUER, ISSUER],
  ] as const)('is kept after a disconnect, without a name in it, for %s', async (_, hint, opened, kept) => {
    const t = await signedInWith(hint, opened);
    await t.session.leave();
    expect(t.signedIn.value).toBeNull();
    expect(t.session.lastService()).toBe(kept);
  });

  it('is gone once forgotten, and views are told', async () => {
    const t = setup({ lastService: ISSUER });
    t.session.forgetLastService();
    expect(t.session.lastService()).toBeNull();
    expect(t.states).toHaveLength(1);
  });

  it('is not kept from a sign-in that failed', async () => {
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    await t.session.start();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.fail(new Error('x'));
    await t.signIn();
    expect(t.session.lastService()).toBeNull();
  });
});

describe('what is above the pod', () => {
  it('is asked of pod-auth by a connected session only, and is unknown otherwise', async () => {
    const above = vi.fn(async () => 'closed' as const);
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER });
    t.auth.accessAboveStorage = above;
    expect(await t.session.accessAboveStorage(`${ISSUER}/alice/`)).toBe('unknown');
    expect(above).not.toHaveBeenCalled();
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID);
    await started;
    const options = { signal: new AbortController().signal };
    expect(await t.session.accessAboveStorage(`${ISSUER}/alice/`, options)).toBe('closed');
    expect(above).toHaveBeenCalledWith(`${ISSUER}/alice/`, options);
    // A pod-auth that cannot say is no permission.
    delete t.auth.accessAboveStorage;
    expect(await t.session.accessAboveStorage(`${ISSUER}/alice/`)).toBe('unknown');
  });
});

describe('a background read to an address the window does not list', () => {
  const FILES = 'https://files.example';

  async function connected(options: Parameters<typeof setup>[0] = {}) {
    const auth = fakeAuth();
    const inner = vi.fn(async () => new Response('ok'));
    auth.nonInteractiveFetch = inner as unknown as typeof fetch;
    const t = setup({ podWindow: true, issuer: ISSUER, fresh: ISSUER, listed: [ISSUER], auth, ...options });
    await t.session.start();
    const started = t.signIn();
    await vi.waitFor(() => expect(t.auth.calls).toContain('login'));
    t.auth.finish(WEBID);
    await started;
    expect(t.session.getState().kind).toBe('connected');
    return { ...t, inner };
  }

  it('is refused at once without asking the app, so no dialog opens, and the session records the address', async () => {
    const t = await connected();
    const read = t.session.getBackgroundFetch('gallery')!;
    const error = await read(`${FILES}/alice/library/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageOriginRefused);
    expect((error as StorageOriginRefused).reason).toBe('needs-approval');
    // No request to the app means no native dialog: nobody pressed anything.
    expect(t.podMode.requested).toEqual([]);
    expect(t.podMode.log).not.toContain('add-origin');
    expect(t.inner).not.toHaveBeenCalled();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['gallery'] } });
  });

  it('still reads a listed address as before', async () => {
    const t = await connected();
    const response = await t.session.getBackgroundFetch('mirror')!(`${ISSUER}/alice/`);
    expect(response.status).toBe(200);
    expect(t.inner).toHaveBeenCalledTimes(1);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
  });

  it('names every reader that was refused for the same address, and asks nothing for any of them', async () => {
    const t = await connected();
    await t.session.getBackgroundFetch('mirror')!(`${FILES}/a`).catch(() => undefined);
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/b`).catch(() => undefined);
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/c`).catch(() => undefined);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['mirror', 'gallery'] } });
    expect(t.podMode.requested).toEqual([]);
  });

  it('asks the app only on the Allow click, for the storage, and drops the approval when it is allowed', async () => {
    const t = await connected();
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    await t.session.allowBlockedOrigin();
    expect(t.podMode.requested).toEqual([FILES]);
    expect(t.podMode.purposes).toEqual(['storage']);
    // The app reloads the window; one that is still here can reach the address now.
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
    expect((await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`)).status).toBe(200);
    expect(t.podMode.requested).toEqual([FILES]);
  });

  it('says asking while the dialog is open', async () => {
    const t = await connected();
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    const answers: unknown[] = [];
    t.session.subscribe((s) => answers.push(s.kind === 'connected' ? s.approval?.answer : null));
    await t.session.allowBlockedOrigin();
    expect(answers[0]).toBe('asking');
  });

  it('after a decline asks no more, and later reads are refused without asking', async () => {
    const t = await connected({ addAnswer: 'declined' });
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    await t.session.allowBlockedOrigin();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['gallery'], answer: 'declined' } });
    await t.session.allowBlockedOrigin();
    const error = await t.session.getBackgroundFetch('mirror')!(`${FILES}/a`).catch((e: unknown) => e);
    expect((error as StorageOriginRefused).reason).toBe('declined');
    expect(t.podMode.requested).toEqual([FILES]);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['gallery', 'mirror'], answer: 'declined' } });
  });

  it('takes a later final refusal for the same address as the answer, so Allow is not offered on stale wording', async () => {
    const t = await connected({ addAnswer: 'declined' });
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['gallery'] } });
    // The gate learns the answer through the interactive fetch, not through the Allow click.
    await t.session.getFetch()!(`${FILES}/a`).catch(() => undefined);
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID, approval: { origin: FILES, readers: ['gallery'], answer: 'declined' } });
  });

  it('forgets the refused reader once a read to that address gets through, so a later pause is not blamed on it', async () => {
    const t = await connected();
    await t.session.getBackgroundFetch('mirror')!(`${FILES}/a`).catch(() => undefined);
    expect(t.session.getState()).toMatchObject({ approval: { readers: ['mirror'] } });
    // Allowed some other way (another pod window session, the interactive fetch), then the mirror reads again.
    await t.session.getFetch()!(`${FILES}/a`);
    await t.session.getBackgroundFetch('mirror')!(`${FILES}/a`);
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
  });

  it('lets the person press again after an answer that came too fast, and stops at the app limit', async () => {
    const t = await connected({ addAnswer: 'too-fast' });
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    await t.session.allowBlockedOrigin();
    expect(t.session.getState()).toMatchObject({ approval: { answer: 'too-fast' } });
    t.podMode.addAnswer = new Error('too_many_prompts');
    await t.session.allowBlockedOrigin();
    expect(t.podMode.requested).toEqual([FILES, FILES]);
    expect(t.session.getState()).toMatchObject({ approval: { answer: 'limit' } });
    await t.session.allowBlockedOrigin();
    expect(t.podMode.requested).toEqual([FILES, FILES]);
  });

  it('keeps a busy app answer open for another press', async () => {
    const t = await connected({ addAnswer: new Error('busy') });
    await t.session.getBackgroundFetch('gallery')!(`${FILES}/a`).catch(() => undefined);
    await t.session.allowBlockedOrigin();
    expect(t.session.getState()).toMatchObject({ approval: { answer: 'busy' } });
    t.podMode.addAnswer = 'requested';
    await t.session.allowBlockedOrigin();
    expect(t.session.getState()).toEqual({ kind: 'connected', webId: WEBID });
  });

  it('asks nothing when no background read was refused', async () => {
    const t = await connected();
    await t.session.allowBlockedOrigin();
    expect(t.podMode.requested).toEqual([]);
  });

  it('leaves the interactive fetch as it was: a request the person made still asks', async () => {
    const t = await connected();
    await t.session.getFetch()!(`${FILES}/a`);
    expect(t.podMode.requested).toEqual([FILES]);
  });
});
