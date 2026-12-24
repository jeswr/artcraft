import { KNOWN_PROVIDERS } from '@jeswr/pod-auth/directory';

/** A pod provider offered as a one-click choice, with a few words about it. `signUpUrl` is where a person without a pod gets one. */
export type PodProvider = { id: string; name: string; issuer: string; description?: string; signUpUrl?: string };

/** The Solid SDK's own directory, in its order. No host is added here. */
export const POD_PROVIDERS: readonly PodProvider[] = KNOWN_PROVIDERS;
