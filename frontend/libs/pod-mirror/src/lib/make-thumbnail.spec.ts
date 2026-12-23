import { describe, expect, it } from 'vitest';
import { fitWithin, makeThumbnail, THUMBNAIL_SIDE } from './make-thumbnail.js';

// What the webview decodes and draws is checked in a real browser, not here: Node has no decoder.
describe('making a thumbnail', () => {
  it('fits the longest side, keeps the shape and never enlarges', () => {
    const wide = fitWithin(4000, 3000);
    expect(wide.width).toBe(THUMBNAIL_SIDE);
    expect(wide.width / wide.height).toBeCloseTo(4 / 3, 1);
    expect(fitWithin(3000, 4000).height).toBe(THUMBNAIL_SIDE);
    expect(fitWithin(100, 50)).toEqual({ width: 100, height: 50 });
    expect(fitWithin(100_000, 1).height).toBe(1);
  });

  it('answers "none" where there is no page to draw in', async () => {
    expect(await makeThumbnail(new Blob(['x']), 'image', new AbortController().signal)).toBeUndefined();
  });
});
