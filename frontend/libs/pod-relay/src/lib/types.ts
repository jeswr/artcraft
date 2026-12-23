import type { PodAsset, PodMediaAddress } from '@storyteller/pod-gallery';
import type { PodReadErrorKind } from '@storyteller/pod-gallery/relay';

/**
 * Why an import did not produce a hosted item. A closed set: no message, URL, token or server text
 * is ever carried, so none can reach a log or the screen through an error.
 *
 * - `declined`: the person answered no to the confirmation.
 * - `aborted`: the caller's signal ended it, or the pod session ended while it ran.
 * - `not-signed-in`: no pod session, or no signed-in ArtCraft account, to attribute the upload to.
 * - `account-changed`: the pod account or the ArtCraft account changed while the import ran.
 * - `unsupported-type`: the bytes are not a type the mirror accepts (sniffed from the bytes, not declared).
 * - `no-hosted-path`: a type the pod holds but ArtCraft has no safe upload for (3D files).
 * - `hosted-unavailable`: the hosted side could not be asked whether an earlier import still exists.
 * - `upload-failed`: ArtCraft did not confirm the upload (a refusal or a lost answer); nothing is known to have arrived.
 * - `upload-may-finish`: the upload was cancelled after it had started; it may still have reached ArtCraft.
 * - `uploaded-unconfirmed`: the file WAS uploaded, and something after that did not finish.
 * - `unexpected`: something in ArtCraft failed before anything was sent (not a read of the pod).
 */
export type RelayErrorKind =
  | 'declined'
  | 'aborted'
  | 'not-signed-in'
  | 'account-changed'
  | 'offline'
  | 'forbidden'
  | 'not-found'
  | 'busy'
  | 'too-large'
  | 'unsupported-type'
  | 'no-hosted-path'
  | 'read-failed'
  | 'journal-unavailable'
  | 'upload-failed'
  | 'upload-may-finish'
  | 'uploaded-unconfirmed'
  | 'hosted-unavailable'
  | 'unexpected';

export type RelayResult<T> = { ok: true; value: T } | { ok: false; error: RelayErrorKind };

/** What an imported item is in the hosted library. The only place a pod item gets a hosted token. */
export interface HostedItem {
  mediaToken: string;
  url: string;
  /** What the bytes are (sniffed), not what the pod declares. */
  kind: HostedKind;
  /** The hosted thumbnail address with `{WIDTH}` still in it, when the hosted side has one already. */
  thumbnailTemplate?: string;
}

/** The kinds ArtCraft has an upload for. */
export type HostedKind = 'image' | 'video' | 'audio';

/**
 * Where an import has got to. `confirm` is the person's turn; nothing is uploaded before it answers yes.
 * `starting`: the person said yes and nothing has been sent yet (the run may be waiting for another
 * window that is importing the same file). `uploading` begins once the intent is written, just before
 * the request goes out.
 */
export type ImportStage = 'reading' | 'checking' | 'confirming' | 'starting' | 'uploading' | 'recording';

/** What will be sent to ArtCraft's servers, shown to the person before the first upload. */
export interface ImportPreview {
  kind: HostedKind;
  /** Bytes that will be uploaded. */
  size: number;
  /** The type found in the bytes themselves. */
  contentType: string;
  /**
   * The exact title that will be sent along with the file: the item's name from the pod, with control and
   * direction characters removed, and clipped. Untrusted text: show it as text.
   */
  name: string | null;
}

export interface ImportOptions {
  signal?: AbortSignal;
  /**
   * Asked once, before the first upload, with what will be sent. The import goes on only for `true`.
   * A caller whose control already said the file is uploaded (the gallery's buttons do) answers yes.
   */
  confirm(preview: ImportPreview): boolean | Promise<boolean>;
  onStage?(stage: ImportStage): void;
}

export interface HostedRelay {
  /**
   * The ONE way a pod item becomes a hosted library item. Reads the item's own file (inside the
   * library's storage), checks and sniffs it, asks `confirm`, uploads it, and records the twin so
   * the mirror never copies it back. An item already imported (same bytes, same accounts) whose
   * hosted copy still exists comes back without an upload.
   */
  import(asset: PodAsset, options: ImportOptions): Promise<RelayResult<HostedItem>>;
  /** Whether this item was imported before (from the journal alone: no pod or hosted request). */
  imported(asset: PodAsset): Promise<boolean>;
  /** Called after every successful import (not for one that was already there). Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

/** The accounts an import is attributed to. Any of the three changing means a different account. */
export interface RelayAccount {
  /** The pod account. */
  webId: string;
  /** The hosted (ArtCraft) username. */
  username: string;
  /** The hosted API origin. */
  host: string;
}

export interface BytesPort {
  /** Reads the whole file at the address the store returned, bounded by `maxBytes`. */
  read(content: PodMediaAddress, options: { maxBytes: number; signal?: AbortSignal }): Promise<{ ok: true; value: { bytes: Blob } } | { ok: false; error: PodReadErrorKind }>;
}

export interface UploadInput {
  blob: Blob;
  fileName: string;
  /** Sent as the item's title: the clipped, cleaned name the confirmation showed. */
  title: string | null;
  /** The upload's idempotency token, from the intent: the same for every retry of it. */
  uuid: string;
  /** Ends the request. The server may still have received it. */
  signal?: AbortSignal;
}

/** The hosted calls. `upload*` answers the new media token or a closed failure. */
export interface HostedPort {
  uploadImage(input: UploadInput): Promise<{ ok: true; token: string } | { ok: false }>;
  uploadVideo(input: UploadInput): Promise<{ ok: true; token: string } | { ok: false }>;
  uploadAudio(input: UploadInput): Promise<{ ok: true; token: string } | { ok: false }>;
  /** `gone`: the hosted side says the item does not exist. `unknown`: it could not say. */
  lookup(token: string, signal?: AbortSignal): Promise<{ state: 'found'; url: string; thumbnailTemplate?: string } | { state: 'gone' } | { state: 'unknown' }>;
}

export interface ImportEntry {
  state: 'uploading' | 'done';
  token?: string;
  descriptionUrl: string;
}

/** The durable record of imports, keyed by the account and the bytes' SHA-256. */
export interface RelayJournal {
  find(account: RelayAccount, sha256: string): Promise<ImportEntry | undefined>;
  /**
   * Written BEFORE the upload; a failure to write it stops the import. Answers the intent's idempotency
   * token (a retry gets the same one), and `created`: true when no intent was open for these bytes, so
   * this call made it. Never replaces an entry that is already `done`.
   */
  begin(account: RelayAccount, entry: { sha256: string; descriptionUrl: string }): Promise<{ uuid: string; created: boolean }>;
  /** The upload's token and the pairing with the pod item: after this the mirror treats the item as saved there. */
  complete(account: RelayAccount, entry: { sha256: string; descriptionUrl: string; token: string }): Promise<void>;
  /**
   * Forgets the entry for these bytes. With `token`: a done entry whose hosted item is gone, removed
   * only while the entry still carries that token (a "done" answer that came from elsewhere, such as a
   * copy the mirror made, never removes an open intent or another import). Without: an open intent
   * whose upload provably never started, removed only while it is still open and has no token.
   */
  forget(account: RelayAccount, sha256: string, token?: string): Promise<void>;
  /** Description URLs of items already imported. */
  importedDescriptions(account: RelayAccount): Promise<ReadonlySet<string>>;
}

export interface RelayPorts {
  /** The accounts right now, or null when the pod or ArtCraft is signed out. Read at every step. */
  account(): RelayAccount | null;
  bytes: BytesPort;
  hosted: HostedPort;
  journal: RelayJournal;
  /** The mirror's sniffer: `undefined` for anything not on its allowlist. */
  sniff(head: Uint8Array): { contentType: string; extension: string } | undefined;
  /** Lowercase hex SHA-256. Defaults to Web Crypto. */
  sha256?(bytes: Blob): Promise<string>;
  /** Largest file imported. The app passes the mirror's ceiling. */
  maxBytes: number;
  /** Runs `work` while no other window holds the same key (a Web Lock). Defaults to running it at once. */
  lock?<T>(key: string, work: () => Promise<T>): Promise<T>;
}
