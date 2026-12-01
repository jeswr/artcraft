import { useSignals } from "@preact/signals-react/runtime";
import { StorytellerApiHostStore } from "@storyteller/api";
import { type PodLibrary, usePodGalleryAccess } from "@storyteller/pod-gallery";
import { PodRelayProvider, type PodRelayAccess, type HostedRelay } from "@storyteller/pod-relay";
import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { authentication } from "~/signals";

/**
 * Offers "Add to ArtCraft library" in My pod, behind the same connected-session gate as the gallery
 * (a connected pod, whose library the gallery can open) and a signed-in ArtCraft account. Without both,
 * nothing is offered and nothing is loaded: the relay's code is one dynamic import made on first use.
 * Mounted inside `PodGalleryHost`, whose access it uses to read pod files.
 */
export function PodRelayHost({ children }: { children: ReactNode }) {
  useSignals();
  const gallery = usePodGalleryAccess();
  const username = authentication.userInfo.value?.username ?? null;
  const webId = gallery?.sessionKey ?? null;
  const galleryRef = useRef(gallery);
  galleryRef.current = gallery;

  const running = useRef<{ key: string; ready: Promise<{ relay: HostedRelay; dispose(): void }> } | null>(null);
  const dispose = () => {
    const old = running.current;
    running.current = null;
    void old?.ready.then((value) => value.dispose()).catch(() => undefined);
  };
  useEffect(() => dispose, []);

  const access = useMemo<PodRelayAccess | null>(() => {
    if (!webId || !username) return null;
    const key = `${webId}\n${username}`;
    return {
      sessionKey: key,
      open: async () => {
        if (running.current?.key !== key) {
          dispose();
          const ready = import("./relay-runtime").then(({ startRelay }) =>
            startRelay({
              openLibrary: async (): Promise<PodLibrary> => {
                const current = galleryRef.current;
                if (!current) throw new Error("not connected");
                return current.open();
              },
              // Read live at every step: a sign-out, or a different pod or ArtCraft account, ends an import.
              account: () => {
                const pod = galleryRef.current?.sessionKey;
                const hosted = authentication.userInfo.peek()?.username;
                return pod && hosted ? { webId: pod, username: hosted, host: StorytellerApiHostStore.getInstance().getApiSchemeAndHost() } : null;
              },
            }),
          );
          running.current = { key, ready };
          ready.catch(() => {
            if (running.current?.ready === ready) running.current = null;
          });
        }
        return (await running.current.ready).relay;
      },
    };
  }, [webId, username]);

  // A different account or none: the old relay (and its journal connection) goes.
  useEffect(() => {
    if (running.current && running.current.key !== access?.sessionKey) dispose();
  }, [access]);

  return <PodRelayProvider access={access}>{children}</PodRelayProvider>;
}
