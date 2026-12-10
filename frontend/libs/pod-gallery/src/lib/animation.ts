// AUTHORED-BY Claude Opus 5.5

/**
 * Whether an image's bytes are an animation, from the bytes alone (never from a declared type or
 * a file name). `unknown` means the answer lies beyond the bytes given: callers that must not show
 * motion treat it as animated.
 */
export type Animation = 'animated' | 'still' | 'unknown';

/** How much of a file `detectAnimation` needs at most: the loader's own sniff window. */
export const ANIMATION_PREFIX_BYTES = 64 * 1024;

const ascii = (bytes: Uint8Array, at: number, text: string): boolean => {
  if (bytes.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] as number) * 0x1000000) + (((bytes[at + 1] as number) << 16) | ((bytes[at + 2] as number) << 8) | (bytes[at + 3] as number));

/**
 * GIF, WebP (VP8X animation flag or an ANIM chunk), PNG (an `acTL` chunk before the first `IDAT`,
 * which is what makes a PNG an APNG) and AVIF (the `avis` image-sequence brand). Every other type
 * is `still`. `bytes` may be a prefix of the file.
 */
export function detectAnimation(bytes: Uint8Array): Animation {
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return gif(bytes);
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return webp(bytes);
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, i) => bytes[i] === value)) return png(bytes);
  if (ascii(bytes, 4, 'ftyp')) return avif(bytes);
  return 'still';
}

/** A GIF is animated when it has a second image, or a looping (NETSCAPE2.0 / ANIMEXTS1.0) extension. */
function gif(bytes: Uint8Array): Animation {
  if (bytes.length < 13) return 'unknown';
  let at = 13;
  const flags = bytes[10] as number;
  if (flags & 0x80) at += 3 * (1 << ((flags & 0x07) + 1));
  let images = 0;
  const skipSubBlocks = (from: number): number => {
    let p = from;
    while (p < bytes.length) {
      const size = bytes[p] as number;
      if (size === 0) return p + 1;
      p += size + 1;
    }
    return -1;
  };
  while (at < bytes.length) {
    const introducer = bytes[at] as number;
    if (introducer === 0x3b) return 'still';
    if (introducer === 0x21) {
      if (at + 1 >= bytes.length) return 'unknown';
      if (bytes[at + 1] === 0xff && bytes[at + 2] === 11 && (ascii(bytes, at + 3, 'NETSCAPE2.0') || ascii(bytes, at + 3, 'ANIMEXTS1.0'))) return 'animated';
      const next = skipSubBlocks(at + 2);
      if (next < 0) return 'unknown';
      at = next;
      continue;
    }
    if (introducer === 0x2c) {
      images++;
      if (images > 1) return 'animated';
      if (at + 10 > bytes.length) return 'unknown';
      const local = bytes[at + 9] as number;
      at += 10;
      if (local & 0x80) at += 3 * (1 << ((local & 0x07) + 1));
      at += 1; // LZW minimum code size
      const next = skipSubBlocks(at);
      if (next < 0) return 'unknown';
      at = next;
      continue;
    }
    // Not a block a GIF can have: stop reading and do not guess.
    return 'unknown';
  }
  return 'unknown';
}

function webp(bytes: Uint8Array): Animation {
  let at = 12;
  while (at + 8 <= bytes.length) {
    const size = (bytes[at + 4] as number) + (bytes[at + 5] as number) * 0x100 + (bytes[at + 6] as number) * 0x10000 + (bytes[at + 7] as number) * 0x1000000;
    if (ascii(bytes, at, 'VP8X')) {
      if (at + 9 > bytes.length) return 'unknown';
      return (bytes[at + 8] as number) & 0x02 ? 'animated' : 'still';
    }
    if (ascii(bytes, at, 'ANIM') || ascii(bytes, at, 'ANMF')) return 'animated';
    // A simple (VP8 / VP8L) WebP has no extended header and cannot be animated.
    if (ascii(bytes, at, 'VP8 ') || ascii(bytes, at, 'VP8L')) return 'still';
    at += 8 + size + (size & 1);
  }
  return 'unknown';
}

function png(bytes: Uint8Array): Animation {
  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = u32(bytes, at);
    if (ascii(bytes, at + 4, 'acTL')) return 'animated';
    if (ascii(bytes, at + 4, 'IDAT') || ascii(bytes, at + 4, 'IEND')) return 'still';
    at += 12 + length;
  }
  return 'unknown';
}

/**
 * The `avis` brand anywhere in the `ftyp` box's compatible brands (the loader admits an AVIF with
 * it anywhere in that list). A box size that cannot be an `ftyp` box (0, meaning "to the end of
 * the file", 1, meaning a 64-bit size, or fewer than 16 bytes), or a box that runs past the bytes
 * given, is `unknown`.
 */
function avif(bytes: Uint8Array): Animation {
  if (bytes.length < 16) return 'unknown';
  const size = u32(bytes, 0);
  if (size < 16 || size > bytes.length) return 'unknown';
  if (ascii(bytes, 8, 'avis')) return 'animated';
  for (let at = 16; at + 4 <= size; at += 4) if (ascii(bytes, at, 'avis')) return 'animated';
  return 'still';
}
