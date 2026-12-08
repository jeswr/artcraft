import { createContext, type ReactNode, useContext } from 'react';
import type { HostedRelay } from './types.js';

/**
 * What the gallery needs to add pod items to the ArtCraft library while a pod is connected. The
 * relay is opened on first use (its code is a lazy chunk), and `sessionKey` changes with the account.
 */
export interface PodRelayAccess {
  readonly sessionKey: string;
  open(): Promise<HostedRelay>;
}

const PodRelayContext = createContext<PodRelayAccess | null>(null);

/** Offers "Add to ArtCraft library" below it. `access` is null without a connected pod and a signed-in ArtCraft account. */
export function PodRelayProvider({ access, children }: { access: PodRelayAccess | null; children: ReactNode }) {
  return <PodRelayContext.Provider value={access}>{children}</PodRelayContext.Provider>;
}

export function usePodRelayAccess(): PodRelayAccess | null {
  return useContext(PodRelayContext);
}
