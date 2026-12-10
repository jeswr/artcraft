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

describe('hostile or broken bytes', () => {
  it('AVIF: the image-sequence brand is found anywhere in the brand list, not only in its first 256 bytes', () => {
    const many = Array.from({ length: 90 }, () => 'mif1');
    expect(detectAnimation(ftyp('avif', ...many, 'avis'))).toBe('animated');
    expect(detectAnimation(ftyp('avif', ...many))).toBe('still');
  });

  it('AVIF: a box size of 0, 1, under 16 or past the bytes given is not called still', () => {
    const box = ftyp('avif', 'avif', 'mif1');
    for (const size of [0, 1, 8, 15, box.length + 4]) {
      const bytes = Uint8Array.from(box);
      bytes.set(be32(size), 0);
      expect(detectAnimation(bytes)).toBe('unknown');
    }
    expect(detectAnimation(box.subarray(0, 12))).toBe('unknown');
  });

  it('PNG: a chunk length of 0xFFFFFFFF, a truncated chunk header and zero-length chunks end in unknown', () => {
    const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    expect(detectAnimation(Uint8Array.from([...header, ...be32(0xffffffff), ...text('tEXt'), 1, 2, 3]))).toBe('unknown');
    expect(detectAnimation(Uint8Array.from([...header, 0, 0, 0, 13, ...text('IH')]))).toBe('unknown');
    const empty: number[] = [];
    for (let i = 0; i < 1000; i++) empty.push(0, 0, 0, 0, ...text('zzZz'), 0, 0, 0, 0);
    expect(detectAnimation(Uint8Array.from([...header, ...empty]))).toBe('unknown');
  });

  it('GIF: an extension with no terminator, or a run of bare extension introducers, is unknown', () => {
    const head = gif(0, false, false);
    expect(detectAnimation(Uint8Array.from([...head, 0x21, 0xfe, 5, 1, 2, 3, 4, 5, 9, 1]))).toBe('unknown');
    expect(detectAnimation(Uint8Array.from([...head, ...new Array(4096).fill(0x21)]))).toBe('unknown');
    expect(detectAnimation(Uint8Array.from([...head, 0x21]))).toBe('unknown');
  });

  it('WebP: a chunk size of 0xFFFFFFFF or a truncated chunk header is unknown', () => {
    const riff = [...text('RIFF'), 0, 0, 0, 0, ...text('WEBP')];
    expect(detectAnimation(Uint8Array.from([...riff, ...text('ICCP'), 0xff, 0xff, 0xff, 0xff, 1, 2]))).toBe('unknown');
    expect(detectAnimation(Uint8Array.from([...riff, ...text('VP8')]))).toBe('unknown');
    expect(detectAnimation(Uint8Array.from([...riff, ...text('VP8X'), 10, 0, 0, 0]))).toBe('unknown');
  });

  it('never throws and always answers one of the three values on random bytes under each header', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff);
    const heads = [text('GIF89a'), [...text('RIFF'), 0, 0, 0, 0, ...text('WEBP')], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 0, ...text('ftyp')]];
    for (let round = 0; round < 2000; round++) {
      const head = heads[round % heads.length] as number[];
      const tail = Array.from({ length: round % 300 }, random);
      expect(['animated', 'still', 'unknown']).toContain(detectAnimation(Uint8Array.from([...head, ...tail])));
    }
  });
});
