declare const podFolderBrand: unique symbol;

/**
 * A folder of the pod library, as an opaque object (not a string), like `PodAssetRef`. Only the
 * library source that listed it can open it: it keeps the address to itself and refuses a folder
 * another source (another library, another account) made.
 */
export interface PodFolderRef {
  readonly [podFolderBrand]: true;
}

/**
 * The library is laid out the way `@jeswr/pod-media-store` writes it: a folder per year, a folder
 * per month inside it, and the items in the month folders. Those are the only folders the store
 * reads; anything else in the library is not shown.
 */
export type PodFolderKind = 'year' | 'month';

export interface PodFolder {
  readonly ref: PodFolderRef;
  readonly kind: PodFolderKind;
  /** What the folder is called on screen: "2026" for a year, "June" for a month. */
  readonly name: string;
}

interface FolderRecord {
  readonly url: string;
  readonly kind: PodFolderKind;
  /** The library container this folder was listed from, at the time it was listed. */
  readonly library: string;
  readonly parent: PodFolderRef | null;
}

const records = new WeakMap<PodFolderRef, FolderRecord>();

/** Made by the folder listing only, from an address the pod's listing returned. */
export function mintPodFolderRef(record: FolderRecord): PodFolderRef {
  const ref = Object.freeze({}) as PodFolderRef;
  records.set(ref, Object.freeze({ ...record }));
  return ref;
}

/** Internal to this library: what the folder listing recorded, or undefined for anything it did not make. */
export function podFolderRecord(ref: unknown): FolderRecord | undefined {
  return typeof ref === 'object' && ref !== null ? records.get(ref as PodFolderRef) : undefined;
}

export function isPodFolderRef(value: unknown): value is PodFolderRef {
  return podFolderRecord(value) !== undefined;
}
