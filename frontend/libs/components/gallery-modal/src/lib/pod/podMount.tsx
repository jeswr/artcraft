import { render } from "@testing-library/react";
import { PodGalleryProvider, type PodGalleryAccess } from "@storyteller/pod-gallery";
import { vi } from "vitest";
import PodGalleryPanel from "./PodGalleryPanel";
import type { testPod } from "./podTestKit";

/** Renders the panel on a test pod. `blocked` is the sentence the host gives while a read was refused for an address. */
export function mount(pod: ReturnType<typeof testPod>, props: { gridColumns?: number; blocked?: string } = {}) {
  const access: PodGalleryAccess = { sessionKey: "https://alice.example/profile/card#me", open: async () => pod.library };
  const onClose = vi.fn();
  const view = render(
    <PodGalleryProvider access={access} blocked={props.blocked ?? null}>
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
      />
    </PodGalleryProvider>,
  );
  return { ...view, onClose };
}

