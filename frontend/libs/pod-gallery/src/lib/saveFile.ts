// AUTHORED-BY Claude Opus 5.5
/**
 * Saving a pod item's original to the person's computer: the shapes the app's saver takes and the
 * file name it is offered. Kept apart from `save.ts` (which reads through the media loader) so the
 * package index can export these without pulling the loader into the entry chunk.
 */

/**
 * The largest file saved from the pod, checked by the page after the read and again by the app before
 * it shows its dialog. The save loader's own byte limit is set to it.
 */
export const POD_SAVE_MAX_BYTES = 100 * 1024 * 1024;

/** What the page hands the app to save: the bytes it read itself and a suggested file name. Never a URL or a path. */
export interface PodSaveFile {
  readonly bytes: Uint8Array;
  /** Already cleaned by `podSaveFileName`; the app cleans it again. Only a suggestion in the save dialog. */
  readonly suggestedName: string;
}

/**
 * What the app answers: `cancelled` when the person closed its save dialog without choosing a place
 * (not an error), `too-large` when the bytes are over its own limit, `failed` when the file could
 * not be written (nothing is left behind), `refused` when the app would not take the request at all
 * (nothing was written), and `unknown` when no clear answer came back (the request failed in
 * transit, or the answer was not one of these), so the file may or may not have been written.
 */
export type PodDiskSaveAnswer = 'saved' | 'cancelled' | 'too-large' | 'failed' | 'refused' | 'unknown';

/**
 * The app's way to put bytes on disk: it shows the native save dialog and writes what it was given
 * to the place the person chose. The page never names a path.
 */
export interface PodDiskSaver {
  save(file: PodSaveFile): Promise<PodDiskSaveAnswer>;
  /** Choose once for a selection. Absent in hosts that only support individual saves. */
  chooseFolder?(count: number): Promise<PodSaveFolder | 'cancelled' | 'failed'>;
}

/** A folder chosen by the person. Saving never prompts again and never overwrites an existing name. */
export interface PodSaveFolder {
  save(file: PodSaveFile): Promise<PodDiskSaveAnswer>;
  close(): Promise<void>;
}

/**
 * The longest name offered, extension included, in UTF-8 BYTES: file systems limit a name to 255
 * bytes (ext4, APFS), and a name of 100 CJK characters is already about 300. The app keeps the same cap.
 */
export const MAX_SAVE_NAME_BYTES = 200;

const FALLBACK_NAME = 'pod-item';

/**
 * Characters that are never kept in a name: control characters (`Cc`), every format character
 * (`Cf`: bidirectional controls that can make a name read differently from what it is, zero-width
 * characters, the soft hyphen, word joiners, invisible operators, interlinear annotations and tag
 * characters), line and paragraph separators, other characters that render as nothing (combining
 * grapheme joiner, Hangul fillers, variation selectors), lone UTF-16 surrogates (`Cs`), path
 * separators and the characters Windows does not allow in a file name. Written as escapes so the
 * pattern can be read.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}/\\:*?"<>|]/gu;

/**
 * Device names Windows reserves. Windows tests the part before the FIRST dot (`NUL.foo.png` and
 * `com1.tar.png` are devices too), and counts superscript digits (`COM¹`).
 */
const RESERVED = /^(con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const isReserved = (base: string) => RESERVED.test((base.split('.')[0] ?? '').trimEnd());

/** A trailing extension the pod's name carries (`.jpg`, `.tar`); replaced by the sniffed one. */
const TRAILING_EXTENSION = /\.[a-z0-9]{1,5}$/i;

/**
 * The file name offered in the save dialog: the item's name made safe, plus the extension of the type
 * SNIFFED in the bytes (never the pod's declared type or the extension in the pod's name). An unknown
 * type gets `.bin`, so the system does not open the file as whatever its name claims.
 */
export function podSaveFileName(name: string | null, sniffedExtension: string | undefined): string {
  const extension = sniffedExtension && /^\.[a-z0-9]{1,8}$/.test(sniffedExtension) ? sniffedExtension : '.bin';
  let base = (name ?? '').normalize('NFC').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  base = base.replace(TRAILING_EXTENSION, '');
  // Leading dots would hide the file; trailing dots and spaces are dropped by Windows.
  base = base.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (isReserved(base)) base = `${FALLBACK_NAME}-${base}`;
  base = truncateUtf8(base, MAX_SAVE_NAME_BYTES - extension.length).replace(/[.\s]+$/, '');
  if (base === '') base = FALLBACK_NAME;
  return `${base}${extension}`;
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, cut between code points. */
function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let out = '';
  let used = 0;
  for (const char of text) {
    used += encoder.encode(char).byteLength;
    if (used > maxBytes) break;
    out += char;
  }
  return out;
}
