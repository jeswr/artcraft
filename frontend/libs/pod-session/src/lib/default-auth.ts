import { createDesktopCodeDriver, type DesktopHost } from '@jeswr/desktop-auth';
import { createPodAuth } from '@jeswr/pod-auth';
import type { PodSessionConfig } from './config.js';
import { refuseSignIn } from './sign-in-gate.js';
import type { AuthOptions, PodAuthPort } from './pod-session.js';

/**
 * pod-auth for a desktop shell: the system browser opens the provider's page and the callback
 * returns through the host's deep-link listener, which `@jeswr/desktop-auth` consumes directly.
 * Nothing here reads, stores or logs the callback URL. The login hint (a WebID or an issuer) is
 * supplied by the caller, so the WebID prompt is refused. `options.fetch` is pod-auth's own
 * transport for its unauthenticated reads (discovery, the client document, the profile): the
 * session passes the origin gate there, so the window's policy and the app's dialog decide
 * which origins those reads may reach. `options.authorizeSignIn` is asked before the code driver
 * does anything: it throws unless the person's own sign-in is in progress, so a background read
 * whose token refresh failed can never open the browser. Without it nothing authorises the browser.
 * `options.signal` is the attempt's cancellation: the driver gets a signal that aborts when either
 * pod-auth's or the attempt's does, so Cancel stops the wait for the browser at once and the
 * driver stops listening for the callback (a late callback then reaches nothing).
 */
export function createDefaultAuth(
  config: PodSessionConfig,
  host: DesktopHost,
  options: AuthOptions = {},
): PodAuthPort {
  // The system browser opens only after the session has shown the person where it is going and
  // they have clicked: the provider is whatever the profile names, so nothing earlier knows it.
  const confirmed: DesktopHost = options.confirmOpen
    ? {
        ...host,
        openUrl: async (url: string) => {
          await options.confirmOpen?.(url);
          return host.openUrl(url);
        },
      }
    : host;
  const driver = createDesktopCodeDriver({ host: confirmed, redirectUri: config.redirectUri });
  const authorize = options.authorizeSignIn ?? refuseSignIn;
  const attempt = options.signal;
  const getCode: typeof driver = async (url, signal) => {
    authorize();
    return driver(url, attempt ? eitherAborts(signal, attempt) : signal);
  };
  return createPodAuth({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    nativeRedirect: true,
    // The person's own storage gets their credentials with the first request, not after a refusal: half
    // the requests, and no read of a public folder answered as a stranger's. It widens nothing: other
    // addresses still have to ask, no sign-in starts, and the session's origin gate is in front of it.
    preemptive: true,
    ui: {
      getWebId: () => Promise.reject(new Error('Signing in with a WebID is not offered')),
      getCode,
    },
  });
}

/**
 * A signal that aborts when either input does, with that input's reason. Built by hand rather
 * than with `AbortSignal.any` so it does not depend on the webview having it.
 */
function eitherAborts(first: AbortSignal, second: AbortSignal): AbortSignal {
  if (first.aborted) return first;
  if (second.aborted) return second;
  const combined = new AbortController();
  const onFirst = () => finish(first);
  const onSecond = () => finish(second);
  const finish = (source: AbortSignal) => {
    first.removeEventListener('abort', onFirst);
    second.removeEventListener('abort', onSecond);
    combined.abort(source.reason);
  };
  first.addEventListener('abort', onFirst, { once: true });
  second.addEventListener('abort', onSecond, { once: true });
  return combined.signal;
}
