import type { NetworkPort, SessionPort } from "@storyteller/pod-mirror";
import type { PodSession } from "@storyteller/pod-session";

/**
 * Connected to the pod as this web id, and no other. The mirror hears only when that changes: a
 * change within the connected state (a background read's address waiting for approval, say) is
 * not a new session, and telling the mirror would make it reopen its store for nothing.
 */
export function sessionPortFor(session: PodSession, webId: string): SessionPort {
  const connected = () => {
    const state = session.getState();
    return state.kind === "connected" && state.webId === webId;
  };
  return {
    isConnected: connected,
    subscribe: (listener) => {
      let last = connected();
      return session.subscribe(() => {
        const now = connected();
        if (now === last) return;
        last = now;
        listener();
      });
    },
  };
}

export function browserNetworkPort(target: Pick<Window, "addEventListener" | "removeEventListener"> = window, nav: Pick<Navigator, "onLine"> = navigator): NetworkPort {
  return {
    isOnline: () => nav.onLine,
    subscribe(listener) {
      target.addEventListener("online", listener);
      target.addEventListener("offline", listener);
      return () => {
        target.removeEventListener("online", listener);
        target.removeEventListener("offline", listener);
      };
    },
  };
}
