import { KNOWN_PROVIDERS } from '@jeswr/pod-auth/directory';

/** A pod provider offered as a one-click choice, with a few words about it. `signUpUrl` is where a person without a pod gets one. */
export type PodProvider = { id: string; name: string; issuer: string; description?: string; signUpUrl?: string };

/** Fine for a person who already has a pod there, but not suggested for a first one: Inrupt PodSpaces may not stay open. */
const SIGN_IN_ONLY: readonly string[] = ['inrupt'];

/** The Solid SDK's own directory, in its order. No host is added here. */
export const POD_PROVIDERS: readonly PodProvider[] = KNOWN_PROVIDERS.map((provider) =>
  SIGN_IN_ONLY.includes(provider.id) ? { ...provider, signUpUrl: undefined } : provider,
);
