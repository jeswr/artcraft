import { render } from "@testing-library/react";
import { PodDeleterProvider, PodGalleryProvider, type PodDeleter, type PodDiskSaver, type PodGalleryAccess } from "@storyteller/pod-gallery";
import { PodRelayProvider, type HostedRelay } from "@storyteller/pod-relay";
import { PodMirrorViewProvider, type PodMirrorView } from "@storyteller/pod-mirror-ui";
import { vi } from "vitest";
import PodGalleryPanel from "./PodGalleryPanel";
import type { PodPicker } from "./PodPicker";
import type { testPod } from "./podTestKit";
import type { PodHostedHandlers } from "./usePodActions";

/** Renders the panel on a test pod. `blocked` is the sentence the host gives while a read was refused for an address. */
export function mount(
  pod: ReturnType<typeof testPod>,
  props: { gridColumns?: number; blocked?: string; relay?: HostedRelay; onImported?: () => void; openError?: unknown; diskSaver?: PodDiskSaver; deleter?: PodDeleter; handlers?: PodHostedHandlers; picker?: PodPicker; mirror?: PodMirrorView } = {},
) {
  const access: PodGalleryAccess = {
    sessionKey: "https://alice.example/profile/card#me",
    open: async () => {
      if (props.openError !== undefined) throw props.openError;
      return pod.library;
    },
  };
  const onClose = vi.fn();
  const view = render(
    <PodRelayProvider access={props.relay ? { sessionKey: access.sessionKey, open: async () => props.relay as HostedRelay } : null}>
    <PodGalleryProvider access={access} blocked={props.blocked ?? null} diskSaver={props.diskSaver ?? null}>
      <PodMirrorViewProvider view={props.mirror ?? null}>
      <PodDeleterProvider deleter={props.deleter ?? null}>
      <PodGalleryPanel
        access={access}
        sourceSwitch={<span data-testid="switch" />}
        onClose={onClose}
        sliderValue={7}
        onSliderChange={() => undefined}
        minColumns={3}
        maxColumns={12}
        gridColumns={props.gridColumns ?? 5}
        imageFit="contain"
        {...(props.onImported ? { onImported: props.onImported } : {})}
        {...(props.handlers ? { handlers: props.handlers } : {})}
        {...(props.picker ? { picker: props.picker } : {})}
      />
      </PodDeleterProvider>
      </PodMirrorViewProvider>
    </PodGalleryProvider>
    </PodRelayProvider>,
  );
  return { ...view, onClose };
}

