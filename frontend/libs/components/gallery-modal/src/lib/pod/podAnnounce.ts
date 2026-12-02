/**
 * A polite live region on the document body, for an import outcome that arrives after the whole
 * gallery has closed: the panel's own region is gone by then. It is created while the panel is open
 * (a region that appears already filled is often not announced) and is kept for the page's life.
 */
const REGION_ID = "pod-import-outcome";

/** Makes sure the region exists, and clears what it last said. Called when the panel mounts. */
export function prepareOutsideRegion(): void {
  if (typeof document === "undefined") return;
  const existing = document.getElementById(REGION_ID);
  if (existing) {
    existing.textContent = "";
    return;
  }
  const region = document.createElement("div");
  region.id = REGION_ID;
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.className = "sr-only";
  region.dataset["testid"] = REGION_ID;
  document.body.appendChild(region);
}

/** Speaks `text` through the region (created now if the panel never prepared it). */
export function speakOutside(text: string): void {
  if (typeof document === "undefined") return;
  prepareOutsideRegion();
  const region = document.getElementById(REGION_ID);
  if (region) region.textContent = text;
}
