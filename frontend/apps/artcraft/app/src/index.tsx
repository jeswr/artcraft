import { StrictMode, useEffect } from "react";
import { useSignals, useSignalEffect } from "@preact/signals-react/runtime";
import { BrowserRouter } from "react-router-dom";
import { MainApp } from "./pages/MainApp";
import { GlobalFileDropHandler } from "./components/GlobalFileDropHandler/GlobalFileDropHandler";
import { createRoot } from "react-dom/client";
import "./styles/normalize.css";
import "./styles/tailwind.css";
import "./styles/base.css";
import EnvironmentVariables from "~/Classes/EnvironmentVariables";
import { pageHeight, pageWidth, persistLogin } from "~/signals";
import { SyncStorytellerApiConfig } from "./api/SyncStorytellerApiConfig";
import { SoundManager } from "@storyteller/soundboard";
import { useModelsStore } from "@storyteller/tauri-api";
import { initPostHogIfAllowed } from "./posthog-init";
import { PodSessionProvider } from "@storyteller/pod-session";
import { podSession, startPodSessionNow } from "./pod/pod-session";
import { notifyPodNotice } from "./pod/pod-notice";
import { PodGalleryHost } from "./pod/PodGalleryHost";
import { PodMirrorHost } from "./pod/PodMirrorHost";
import { PodRelayHost } from "./pod/PodRelayHost";

// TODO(bt,2025-04-19): Make these configurable
const ENV = {
  GOOGLE_API: "https://studio.storyteller.ai",
  FUNNEL_API: "https://studio.storyteller.ai",
  CDN_API: "https://cdn-2.fakeyou.com",
  GRAVATAR_API: "https://studio.storyteller.ai",
  DEPLOY_PRIME_URL: "https://studio.storyteller.ai",
};

const GlobalSettingsManager = ({ env }: { env: Record<string, string> }) => {
  console.log("GlobalSettingsManager()");

  void SyncStorytellerApiConfig();

  useSignals();

  useSignalEffect(() => {
    void persistLogin();
  });

  /// Initizations that depends on ENV vars ///
  useEffect(() => {
    EnvironmentVariables.initialize(env);
    if (import.meta.env.DEV) {
      return;
    }
    initPostHogIfAllowed(import.meta.env.VITE_POSTHOG_API_KEY);
  }, [env]);

  // Apply stored theme early on mount
  useEffect(() => {
    const key = "st-theme";
    const value = (localStorage.getItem(key) || "gray").trim();
    const allowed = ["light", "gray", "black", "aurora", "sunset", "gradient"];
    const normalized = value === "gradient" ? "aurora" : value;
    const theme = allowed.includes(value) ? (normalized as string) : "gray";
    const root = document.documentElement;
    const toRemove: string[] = [];
    root.classList.forEach((c) => {
      if (c.startsWith("theme-")) toRemove.push(c);
    });
    toRemove.forEach((c) => root.classList.remove(c));
    root.classList.add(`theme-${theme}`);
  }, []);

  /// Initizations that run only once on 1ST mount ///
  function setPage() {
    // TODO address this issue with zooming
    pageHeight.value = window.innerHeight;
    pageWidth.value = window.innerWidth;
  }

  useEffect(() => {
    setPage();
    window.addEventListener("resize", setPage);
    return () => {
      window.removeEventListener("resize", setPage);
    };
  }, []);

  useEffect(() => {
    SoundManager.install();
  }, []);

  // Reconcile the model dropdowns against the backend omni listing once on boot.
  // The store is already seeded with the static overlay, so a failure here is a
  // no-op (the UI keeps the overlay models).
  useEffect(() => {
    void useModelsStore.getState().loadModelsFromBackend();
  }, []);

  return null;
};

// TODO: Replace environment variables from `root.tsx`
createRoot(document.getElementById("root")!).render(
  <>
    <StrictMode>
      <BrowserRouter>
        <PodSessionProvider
          session={podSession}
          startNow={startPodSessionNow()}
          onNotice={notifyPodNotice}
        >
          <PodGalleryHost session={podSession}>
            <PodRelayHost>
              <PodMirrorHost session={podSession}>
                <GlobalSettingsManager env={ENV} />
                <div className="topbar-spacer" data-tauri-drag-region={true} />
                <MainApp />
                <GlobalFileDropHandler />
              </PodMirrorHost>
            </PodRelayHost>
          </PodGalleryHost>
        </PodSessionProvider>
      </BrowserRouter>
    </StrictMode>
  </>,
);
