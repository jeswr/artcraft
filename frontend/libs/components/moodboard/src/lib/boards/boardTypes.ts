// The board model is the source of truth for the moodboard feature. Both the
// Grid view (virtualized masonry) and the Canvas view render from it. Items
// carry a deterministic `aspect` so the masonry positioner can lay out and
// virtualize without measuring the DOM.

export type BoardItemKind = "image" | "video" | "text" | "link" | "color";

export type ViewMode = "grid" | "canvas";

// Grid density maps to a target column width + gap (see gridLayout.ts). Named
// rather than numeric so it reads well in the UI and persists stably.
export type GridDensity = "comfortable" | "cozy" | "compact";

declare const boardPodRefBrand: unique symbol;

// Where a picture or video brought back from the person's pod stands there
// ("Open from my pod"): the pod address of its copy, or the status its pod copy
// recorded. Opaque to this library (which has no pod dependency): only the pod
// copier reads it. Branded so it can never be used where a hosted token, URL or
// pod asset is expected. Make one with `toBoardPodRef`.
export type BoardPodRef = (
  | { readonly asset: string }
  | { readonly status: string; readonly reason?: string }
) & { readonly [boardPodRefBrand]: true };

// A copy of `value` as a BoardPodRef when it has one of the two shapes, else
// undefined. Shape only: the pod copier checks the content.
export function toBoardPodRef(value: unknown): BoardPodRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length === 1 && typeof v.asset === "string") {
    return { asset: v.asset } as BoardPodRef;
  }
  if (typeof v.status === "string" && keys.every((k) => k === "status" || k === "reason")) {
    if (v.reason !== undefined && typeof v.reason !== "string") return undefined;
    return (v.reason === undefined ? { status: v.status } : { status: v.status, reason: v.reason }) as BoardPodRef;
  }
  return undefined;
}

interface BoardItemBase {
  id: string;
  kind: BoardItemKind;
  // null = ungrouped (lives in the board's default flow).
  sectionId: string | null;
  createdAt: number;
  tags: string[];
  // height / width ratio used by the masonry positioner.
  aspect: number;
  // 0 = unrated; 1-5 reserved for Lightroom-style triage (Phase 3).
  rating: number;
}

export interface BoardImageItem extends BoardItemBase {
  kind: "image";
  src: string;
  mediaId: string | null;
  naturalW: number;
  naturalH: number;
  caption: string;
  // Set on an item brought back from the pod; kept so its pod copy is
  // written back unchanged. Without a mediaId the item is a placeholder.
  podRef?: BoardPodRef;
}

export interface BoardVideoItem extends BoardItemBase {
  kind: "video";
  src: string;
  mediaId: string | null;
  naturalW: number;
  naturalH: number;
  podRef?: BoardPodRef;
}

export interface BoardTextItem extends BoardItemBase {
  kind: "text";
  text: string;
}

export interface BoardLinkItem extends BoardItemBase {
  kind: "link";
  url: string;
  title: string;
  description: string;
  image: string | null;
  // A link brought back from the pod: shown as plain text, never opened,
  // and its preview and favicon are not loaded.
  inert?: true;
}

export interface BoardColorItem extends BoardItemBase {
  kind: "color";
  color: string;
}

export type BoardItem =
  | BoardImageItem
  | BoardVideoItem
  | BoardTextItem
  | BoardLinkItem
  | BoardColorItem;

export interface BoardSection {
  id: string;
  name: string;
  // Header-collapsed in the grid. Persists so a tidied board stays tidy.
  collapsed?: boolean;
}

export interface Board {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  // Display / z order for items in the grid.
  itemOrder: string[];
  items: Record<string, BoardItem>;
  sections: BoardSection[];
  // Server-side project token (media_file_token of the mood_board document),
  // set by the first successful remote save. Absent/null for local-only
  // boards and for library payloads persisted before remote sync existed.
  remoteToken?: string | null;
  // User id of the account this board syncs to, stamped at hydration/first
  // push. localStorage is machine-shared, so the sync layer refuses to push
  // a board owned by a different account (cross-account write protection).
  // Absent/null = unowned local board, adoptable by whoever pushes it first.
  ownerId?: string | null;
  // Durable dirty flag: true when local edits haven't reached the server
  // yet. Persisted so a closed tab resumes its pending push next session,
  // and so hydration knows local content is newer than the server copy.
  needsSync?: boolean;
  // "pod": brought back from the person's pod ("Open from my pod"). Such a
  // board lives on this computer and its pod copy only: the hosted sync never
  // saves, creates, deletes or hydrates it, so nothing read from the pod
  // reaches the hosted server (pod content goes to hosted code only through
  // the pod gallery's HostedRelay.import). Set when the board is inserted and
  // persisted with it; it does not depend on the board still holding a pod
  // picture.
  origin?: "pod";
  // The copy id of this board's copy on the person's pod (an opaque name the
  // pod copier mints; it grants nothing). Recorded by the copier when it first
  // copies the board, and on a board brought back from the pod, so the copier
  // can pair the board with its existing pod copy if its own records are lost.
  // Never part of the hosted document.
  podCopyId?: string;
}

// Nominal aspect ratios for non-media items, so masonry stays deterministic.
export const TEXT_ITEM_ASPECT = 0.62;
export const LINK_ITEM_ASPECT = 0.92;
export const COLOR_ITEM_ASPECT = 1;
