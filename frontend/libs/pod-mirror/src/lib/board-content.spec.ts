// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot, containsHostedMediaUrl } from './board-content.js';
import type { ItemState } from './types.js';

const ROOT = 'https://pod.example/alice/';
const SAVED: Record<string, ItemState> = {
  m_secret1: { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/a`, thumbnail: 'none' },
  m_secret2: { kind: 'pending', attempts: 0 },
  m_elsewhere: { kind: 'saved', descriptionUrl: 'https://evil.example/alice/creative-assets/2026/12/x', thumbnail: 'none' },
};
const stateOf = (token: string) => SAVED[token];

function board(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    id: 'b1',
    name: 'Colour studies',
    ownerId: 'u1',
    itemOrder: ['i1', 'i2', 'i3', 'i4'],
    items: {
      i1: { id: 'i1', kind: 'image', mediaId: 'm_secret1', src: 'https://cdn-2.fakeyou.com/media/a.png', sectionId: null, createdAt: 1, tags: ['warm'], aspect: 1, rating: 0, naturalW: 10, naturalH: 10, caption: 'dusk' },
      i2: { id: 'i2', kind: 'video', mediaId: 'm_secret2', src: 'blob:abc', sectionId: null, createdAt: 2, tags: [], aspect: 1, rating: 0, naturalW: 10, naturalH: 10 },
      i3: { id: 'i3', kind: 'text', text: 'Mood: warm evening light', sectionId: null, createdAt: 3, tags: [], aspect: 0.6, rating: 0 },
      i4: { id: 'i4', kind: 'link', url: 'https://example.org/ref', title: 'Ref', description: '', image: null, sectionId: null, createdAt: 4, tags: [], aspect: 0.9, rating: 0 },
    },
    sections: [],
    ...overrides,
  };
}

const canvas = (src = 'https://cdn.storyteller.ai/x.png'): CanvasSnapshot => ({
  nodes: {
    n1: { id: 'n1', kind: 'image', mediaId: 'm_secret1', src, parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 0, naturalW: 1, naturalH: 1 },
    n2: { id: 'n2', kind: 'image', mediaId: 'm_elsewhere', src: '', parentId: null, x: 0, y: 0, width: 1, height: 1, rotation: 0, zIndex: 1, naturalW: 1, naturalH: 1 },
  },
  rootOrder: ['n1', 'n2', 'gone'],
  viewport: { zoom: 1, pan: { x: 0, y: 0 } },
});

describe('the pod-side board document', () => {
  it('names saved media only by pod IRI and carries no hosted token, src or URL', async () => {
    const built = await buildPodBoardContent(board(), canvas(''), stateOf, ROOT);
    if (!built.ok) throw new Error('refused');
    expect(built.json).not.toMatch(/m_secret|fakeyou|storyteller|blob:|"src"|mediaId/);
    expect(built.hasPart).toEqual([`${ROOT}creative-assets/2026/12/a#it`]);
    const doc = JSON.parse(built.json);
    expect(doc.board.items.i1.pod).toEqual({ asset: `${ROOT}creative-assets/2026/12/a#it` });
    expect(doc.board.items.i2.pod).toEqual({ status: 'pending' });
    expect(doc.board.items.i1.caption).toBe('dusk');
    expect(doc.board.items.i3.text).toMatch(/warm/);
    // D4: canvas nodes are projected too, with layout and no URL.
    expect(doc.canvas.nodes.n1.pod).toEqual({ asset: `${ROOT}creative-assets/2026/12/a#it` });
    expect(doc.canvas.rootOrder).toEqual(['n1', 'n2']);
  });

  it('never makes a member of a recorded address outside the storage root (review 12)', async () => {
    const built = await buildPodBoardContent(board({ itemOrder: [], items: {} }), canvas(''), stateOf, ROOT);
    if (!built.ok) throw new Error('refused');
    expect(built.hasPart.every((iri) => iri.startsWith(ROOT))).toBe(true);
    expect(JSON.parse(built.json).canvas.nodes.n2.pod).toEqual({ status: 'not-copied', reason: 'unusable-record' });
  });

  it('refuses the whole board when user content holds a hosted media URL (D5)', async () => {
    const text = board({ items: { ...board().items, i3: { ...board().items['i3']!, text: 'see https://cdn-2.fakeyou.com/media/x.png' } } });
    expect(await buildPodBoardContent(text, null, stateOf, ROOT)).toEqual({ ok: false, reason: 'hosted-url' });
    const link = board({ items: { ...board().items, i4: { ...board().items['i4']!, image: 'https://storage.googleapis.com/vocodes-public/p.jpg' } } });
    expect((await buildPodBoardContent(link, null, stateOf, ROOT)).ok).toBe(false);
    const canvasText: CanvasSnapshot = { nodes: { t: { id: 't', kind: 'text', text: 'cdn.storyteller.ai/m/1.png' } }, rootOrder: ['t'] };
    expect((await buildPodBoardContent(board(), canvasText, stateOf, ROOT)).ok).toBe(false);
  });

  it('gives an equal hash for equal content and a different one when anything written changes', async () => {
    const a = await buildPodBoardContent(board(), null, stateOf, ROOT);
    const b = await buildPodBoardContent(board(), null, stateOf, ROOT);
    const renamed = await buildPodBoardContent(board({ name: 'Other' }), null, stateOf, ROOT);
    const saved = await buildPodBoardContent(board(), null, (t) => (t === 'm_secret2' ? { kind: 'saved', descriptionUrl: `${ROOT}creative-assets/2026/12/b`, thumbnail: 'none' } : stateOf(t)), ROOT);
    if (!a.ok || !b.ok || !renamed.ok || !saved.ok) throw new Error('refused');
    expect(a.hash).toBe(b.hash);
    expect(renamed.hash).not.toBe(a.hash);
    expect(saved.hash).not.toBe(a.hash);
  });
});

describe('containsHostedMediaUrl', () => {
  it('finds hosted addresses with or without a scheme, encoded, and on subdomains', () => {
    for (const text of ['https://cdn-2.fakeyou.com/a.png', 'look: cdn.storyteller.ai/m/1', 'https%3A%2F%2Fcdn.storyteller.ai%2Fx', 'storage.googleapis.com/vocodes-public/x', 'HTTPS://API.STORYTELLER.AI/v1/media']) {
      expect(containsHostedMediaUrl(text)).toBe(true);
    }
  });

  it.each([
    'https://cdn.storyteller。ai/x',
    'https://cdn.storyteller．ai/x',
    'https://cdn.storyteller｡ai/x',
    'ｈｔｔｐｓ：／／ｃｄｎ．ｓｔｏｒｙｔｅｌｌｅｒ．ａｉ／x',
    String.raw`https:\\cdn-2.fakeyou.com\media\x`,
    'https://vocodes-public.storage.googleapis.com/x.png',
    'See (https://storage.googleapis.com/download/storage/v1/b/vocodes-public/o/x).',
    'https://www.googleapis.com/storage/v1/b/vocodes-public/o/x?alt=media',
    'https://storage.cloud.google.com/vocodes-public/x',
    'https://example.org/preview/https://reader@vocodes-public.storage.googleapis.com/x',
    'look here: //person@www.googleapis.com/other/../b/vocodes-public/o/x',
    'https://cdn-2.fakeyou.com./x',
    'https://cdn-2.fakeyou.com.../x',
    'www.storyteller.ai../media/x',
    'https:/cdn-2.fakeyou.com/x',
    'HTTPS:/cdn-2.fakeyou.com/x',
    'https:/www.getartcraft.com/media/m_example',
    'https://www.fakeyou.com/media/m_example',
    'https://app.storyteller.ai/v1/media_files/file/m_abc',
    'https://www.fakeyou.com/v1/media_files/file/m_abc',
    'https://fakeyou.com//media/x',
    'https://foo.cdn.storyteller.ai/x',
    'https://frontend-cdn.storyteller.ai/x',
    'https://hax.storyteller.ai/segmentation/x',
    'https://style.storyteller.ai/x',
    'https://unlisted.fakeyou.com/x',
    'https://studio.storyteller.ai/avatar/example-hash',
    'https://studio.storyteller.ai/vocodes-public/media/x.png',
    'https://sub.www.storyteller.ai/x',
    'https://storage.storyteller.ai/asset',
    'https://media.artcraft.ai/file',
    'https://frontend-cdn.fakeyou.com/file',
    String.raw`https:\/\/cdn-2.fakeyou.com\/media\/x.png`,
    'https%253A%252F%252Fcdn-2.fakeyou.com%252Fx',
    'https://getartcraft.com/media/m_x',
    'https://api.getartcraft.com/v1/media',
    'https://api2.getartcraft.com/v1/media_files/x',
    'https://upload-1.artcraft.ai/x',
    'https://media2.artcraft.ai/x',
    'https://foo-storage.artcraft.ai/x',
    'https://unlisted.getartcraft.com/x',
    'https://studio.artcraft.ai/x',
    'https://cdn.artcraft.ai/placeholder',
    '99%: https%25253A%25252F%25252Fcdn.storyteller.ai%25252Fx',
    'https://upload.storyteller.ai./media/x',
    'https://desktop.getartcraft.com/media/x',
    'https://storage.googleapis.com./vocodes-public/x',
    'https://www.storyteller.ai/v1/media_file/rename/x',
    'https://www.storyteller.ai/v1/media/x',
    'https://www.storyteller.ai/v2/media_files/x',
    'https://app.fakeyou.com/V3/anything',
    'https://www.storyteller.ai/vocodes-public/x',
    'https://getartcraft.com/assets/Vocodes-Public/x.png',
    'https://studio.fakeyou.com/media/x.png',
  ])('refuses hosted media in %s', (text) => {
    expect(containsHostedMediaUrl(text)).toBe(true);
  });

  it('leaves other addresses and prose alone', () => {
    for (const text of ['https://example.org/storyteller.ai', 'made with storyteller.ai today', 'https://notstoryteller.ai.example/x', 'storage.googleapis.com/other-bucket/x', 'https://getartcraft.com.example/media/x', 'https://cdn.artcraft.ai.example/media/x',
      'https://vocodes-public.storage.googleapis.com.example/x', 'https://www.googleapis.com/b/vocodes-public-other/o/x',
      'https://other.example/b/vocodes-public/o/x', 'https://www.googleapis.com/other?q=/vocodes-public/x']) {
      expect(containsHostedMediaUrl(text)).toBe(false);
    }
  });

  it.each([
    'https://getartcraft.com/download',
    'https://www.storyteller.ai/pricing',
    'https://fakeyou.com/',
    'https://artcraft.ai/blog/post',
    'https://app.storyteller.ai/help',
    'https://app.artcraft.ai/help',
    'https://www.getartcraft.com../download',
    'https://studio.fakeyou.com/docs',
    'https://desktop.storyteller.ai/download',
    'https://www.fakeyou.com/m_example',
    'https://storyteller.ai/blog/m_example',
    'see getartcraft.com/download for the app',
    'https://desktop.getartcraft.com/help',
    'https:/getartcraft.com/media-kit',
    'https://www.storyteller.ai/videos/intro',
    'https://www.storyteller.ai/v2-launch',
    'https://storyteller.ai/blog/v1/notes',
  ])('preserves an ordinary website link in the board: %s', async (url) => {
    const built = await buildPodBoardContent(board({
      itemOrder: ['link'], items: { link: { id: 'link', kind: 'link', url } },
    }), null, stateOf, ROOT);
    expect(built.ok && JSON.parse(built.json).board.items.link.url).toBe(url);
  });
});
