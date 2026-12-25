import type { BackgroundReader, OriginApproval, PodSessionErrorKind, PodSessionState, StorageUnknownReason, UnsupportedReason } from './state.js';

/** What to say when this computer cannot connect a pod at all. The reason is below, for "Details". */
export const UNSUPPORTED_SENTENCE = 'This computer cannot connect a pod safely. Updating your system may help.';

/** One technical reason for each closed word. No message carries a host's text, token or URL. */
export const UNSUPPORTED_TEXT: Record<UnsupportedReason, string> = {
  'insecure-context': 'this window is not a secure context',
  'web-locks-missing': 'this webview has no Web Locks',
  'web-locks-broken': 'this webview does not enforce Web Locks',
  'indexeddb-missing': 'this webview has no IndexedDB',
  'webcrypto-missing': 'this webview has no Web Crypto',
  'key-not-persistable': 'this webview cannot keep a sign-in key safely',
};

export const ERROR_TEXT: Record<PodSessionErrorKind, string> = {
  'invalid-issuer': 'That does not look like a pod address. Try something like solidcommunity.net.',
  'invalid-config': 'Connecting a pod is set up incorrectly in this build.',
  'not-configured': 'Connecting a pod is not set up in this build yet.',
  'policy-not-applied': 'ArtCraft could not start sign-in safely, so it stopped. Restart ArtCraft and try again.',
  'window-not-clean': 'ArtCraft could not start sign-in safely in this window. Restart ArtCraft and try again.',
  'request-failed': 'ArtCraft could not finish that step. Try again.',
  'connect-declined-earlier': 'You pressed Cancel for this address three times, so ArtCraft stopped asking. To connect to it, quit and reopen ArtCraft.',
  'connect-limit': 'Too many attempts to connect. Quit and reopen ArtCraft to continue.',
  'browser-open-failed': 'ArtCraft could not open your browser.',
  'sign-in-timed-out': 'Sign-in took too long and was stopped. Try again.',
  'sign-in-failed': 'Sign-in did not finish. Check the address and try again.',
  'restore-failed': 'ArtCraft could not reconnect to your pod.',
  'session-ended': 'You have been signed out of your pod. Sign in again to keep saving to it.',
  'sign-in-again-wait': 'ArtCraft waits a little before it asks again. Try again in a few seconds; after several refusals it takes longer.',
  'sign-in-again-limit': 'Too many sign-in attempts. Quit and reopen ArtCraft to continue.',
  'origin-declined': 'Your pod is not connected: you did not allow an address it needs. To be asked again, disconnect and connect again.',
  'origin-limit': 'Your pod needs more addresses than ArtCraft may ask about at once. Disconnect, quit and reopen ArtCraft, then connect again.',
  'approval-wait': 'ArtCraft waits a little before it asks again. Press Connect in a few seconds; after several refusals it takes longer.',
  'approval-too-fast': 'That answer came too quickly to count, so nothing changed. Wait a few seconds and try again.',
  'invalid-response': 'ArtCraft could not understand what your pod answered, so it did not sign in. Check the address and try again.',
  'wipe-failed': 'ArtCraft could not finish removing your sign-in from this computer. Try again; if it keeps failing, quit and reopen ArtCraft.',
};

/**
 * Why a connected session cannot make pod requests as the person: pod-auth found no storage for
 * the WebID, so it sends no credentials to any pod and nothing is read or saved. Each says what
 * happens, why where there is more to say, and what the person can do. Only a start asks again.
 */
const CANNOT_FIND = "You are signed in, but ArtCraft cannot find your pod's storage, so nothing is being copied.";
const ASK_TO_ADD = 'Ask the people who run your pod to add the storage address to your profile, then reopen ArtCraft.';
export const STORAGE_UNKNOWN_TEXT: Record<StorageUnknownReason, string> = {
  'no-storage-declared': `${CANNOT_FIND} ${ASK_TO_ADD}`,
  'profile-redirected': `${CANNOT_FIND} Your profile has moved to another address, and does not say where the storage is. ${ASK_TO_ADD}`,
  'storage-unconfirmed': `${CANNOT_FIND} Your pod gives two different answers about where it is. ${ASK_TO_ADD}`,
  'discovery-failed': `${CANNOT_FIND} Your pod did not answer when ArtCraft asked. Reopen ArtCraft to try again.`,
  'server-storage-ineligible': `${CANNOT_FIND} The address your pod gives is not one ArtCraft can use safely (for example, one without https). ${ASK_TO_ADD}`,
  'storage-ineligible':
    'You are signed in, but the storage address in your profile is not one ArtCraft can use safely (for example, one without https), so nothing is being copied. Ask the people who run your pod to correct it, then reopen ArtCraft.',
};

/**
 * Settings, while a background read is waiting for an address (`OriginApproval`). The address is
 * read from the profile or the pod's own listings, so it is not known to be true. The one source of
 * these sentences; the gallery and the copy to the pod say the short form, `originBlockedText`.
 */
export function originApprovalText(approval: OriginApproval): string {
  const { origin } = approval;
  const intro = `Your pod says some of your files are at ${origin}`;
  switch (approval.answer) {
    case 'declined':
      return `${intro}, which you did not allow, so they are not read. To be asked again, disconnect and connect again.`;
    case 'limit':
      return `${intro}, but ArtCraft has asked about as many addresses as it may. Disconnect, quit and reopen ArtCraft, then connect again.`;
    case 'asking':
      return `Answer ArtCraft's question about ${origin}.`;
    default:
      return `${intro}. ArtCraft has not contacted it. Only allow it if you recognise it; ArtCraft will reload.${approval.answer ? ` ${APPROVAL_RETRY_TEXT[approval.answer]}` : ''}`;
  }
}

/** After an Allow that changed nothing. Shared by a sign-in's approval and a background read's. */
export const APPROVAL_RETRY_TEXT = {
  'too-fast': 'That answer came too quickly to count. Press Allow again.',
  busy: 'ArtCraft waits a little before it asks again. Press Allow in a few seconds.',
  failed: 'ArtCraft could not ask about it. Press Allow to try again.',
} as const;

/**
 * What "My pod" (`gallery`) or the copy to the pod (`mirror`) says while one of its reads was
 * refused for an address this window may not contact. Short form of `originApprovalText`.
 */
export function originBlockedText(approval: OriginApproval, reader: BackgroundReader): string {
  const what = reader === 'gallery' ? 'Part of your pod could not be read' : 'Saving to your pod is waiting';
  const { origin } = approval;
  switch (approval.answer) {
    case 'declined':
      return `${what}: you did not allow ${origin}. To be asked again, disconnect and connect again.`;
    case 'limit':
      return `${what}: it needs ${origin}, but ArtCraft has asked about as many addresses as it may.`;
    default:
      return `${what}: it needs ${origin}, which you have not allowed yet. You can allow it in Settings, under Accounts.`;
  }
}

/** Disconnected, but the provider did not answer the sign-out. */
export const SIGNED_OUT_HERE_TEXT =
  'Disconnected on this computer. Your pod could not be told, so it may still count you as signed in there for a while. Everything in it is still there.';

/** What follows at once from a press in Settings, which says it beside the button: not said twice. */
const SAID_IN_THE_FORM: ReadonlySet<PodSessionErrorKind> = new Set<PodSessionErrorKind>(['invalid-issuer', 'approval-wait', 'approval-too-fast', 'sign-in-again-wait']);

export type Notice = { level: 'success' | 'error'; message: string };

/**
 * A short notice for a state change the person may not be looking at: the window is rebuilt
 * between steps, so the answer must not depend on the Settings pane being open.
 */
export function noticeFor(previous: PodSessionState | null, next: PodSessionState): Notice | null {
  if (previous?.kind === next.kind && JSON.stringify(previous) === JSON.stringify(next)) return null;
  switch (next.kind) {
    case 'connected':
      // Only for a sign-in the person just made; reopening ArtCraft reconnects without a word.
      return previous?.kind === 'signing-in' ? { level: 'success', message: 'Connected to your pod.' } : null;
    case 'disconnected':
      if (next.outcome === 'disconnected') {
        return { level: 'success', message: 'Disconnected. Everything in your pod is still there.' };
      }
      return null;
    case 'signed-out-locally':
      return {
        level: 'error',
        message: SIGNED_OUT_HERE_TEXT,
      };
    case 'error':
      if (SAID_IN_THE_FORM.has(next.error)) return null;
      return { level: 'error', message: ERROR_TEXT[next.error] };
    default:
      return null;
  }
}
