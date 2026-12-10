// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { detectAnimation } from './animation.js';

const text = (value: string) => Array.from(value, (c) => c.charCodeAt(0));
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le32 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

/** A GIF with `frames` images, each one tiny data sub-block, optionally with a looping extension. */
function gif(frames: number, loop = false, end = true): Uint8Array {
  const out = [...text('GIF89a'), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff]; // 1x1, 2-colour table
  if (loop) out.push(0x21, 0xff, 11, ...text('NETSCAPE2.0'), 3, 1, 0, 0, 0);
  for (let i = 0; i < frames; i++) {
    out.push(0x21, 0xf9, 4, 0, 10, 0, 0, 0); // graphic control
    out.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0);
  }
  if (end) out.push(0x3b);
  return Uint8Array.from(out);
}

function png(chunks: string[]): Uint8Array {
  const out = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const type of chunks) {
    const data = type === 'IHDR' ? [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0] : type === 'acTL' ? [0, 0, 0, 2, 0, 0, 0, 0] : [1, 2, 3];
    out.push(...be32(data.length), ...text(type), ...data, 0, 0, 0, 0);
  }
  return Uint8Array.from(out);
}

function webp(chunks: [string, number[]][]): Uint8Array {
  const body: number[] = [...text('WEBP')];
  for (const [type, data] of chunks) body.push(...text(type), ...le32(data.length), ...data, ...(data.length & 1 ? [0] : []));
  return Uint8Array.from([...text('RIFF'), ...le32(body.length), ...body]);
}

const ftyp = (major: string, ...brands: string[]) => Uint8Array.from([...be32(16 + 4 * brands.length), ...text('ftyp'), ...text(major), 0, 0, 0, 0, ...brands.flatMap(text)]);

describe('telling an animation from a still picture by its bytes', () => {
  it('GIF: a second image or a looping extension is an animation; one image to the trailer is still', () => {
    expect(detectAnimation(gif(1))).toBe('still');
    expect(detectAnimation(gif(2))).toBe('animated');
    expect(detectAnimation(gif(1, true))).toBe('animated');
  });

  it('GIF: a single image whose end lies beyond the bytes given is not called still', () => {
    expect(detectAnimation(gif(1, false, false))).toBe('unknown');
    expect(detectAnimation(gif(1).subarray(0, 20))).toBe('unknown');
  });

  it('PNG: acTL before the image data is an APNG; image data first is still', () => {
    expect(detectAnimation(png(['IHDR', 'acTL', 'IDAT', 'IEND']))).toBe('animated');
    expect(detectAnimation(png(['IHDR', 'IDAT', 'acTL', 'IEND']))).toBe('still');
    expect(detectAnimation(png(['IHDR']))).toBe('unknown');
  });

  it('WebP: the extended header animation flag or an ANIM chunk is an animation; a simple WebP is still', () => {
    expect(detectAnimation(webp([['VP8X', [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]]]))).toBe('animated');
    expect(detectAnimation(webp([['VP8X', [0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]]]))).toBe('still');
    expect(detectAnimation(webp([['ANIM', [0, 0, 0, 0, 0, 0]]]))).toBe('animated');
    expect(detectAnimation(webp([['VP8 ', [1, 2, 3, 4]]]))).toBe('still');
  });

  it('AVIF: the image-sequence brand is an animation', () => {
    expect(detectAnimation(ftyp('avis', 'avis', 'mif1'))).toBe('animated');
    expect(detectAnimation(ftyp('avif', 'avif', 'mif1'))).toBe('still');
  });

  it('anything else, including a declared-GIF file whose bytes are a JPEG, is decided by the bytes', () => {
    expect(detectAnimation(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))).toBe('still');
    expect(detectAnimation(new Uint8Array(0))).toBe('still');
  });
});
