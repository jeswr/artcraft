// AUTHORED-BY Claude Opus 5.5
import { describe, expect, it } from 'vitest';
import { type BoardSnapshot, buildPodBoardContent, type CanvasSnapshot } from './board-content.js';
import { canonicalJson } from './board-pod-ref.js';
import { checkCanvasTree, keepLocalMedia, pairedHostedTokens, parsePodBoardContent, RESTORE_LIMITS, toLocalBoard, type TreeNode, type ValidatedPodBoard } from './board-restore-content.js';
import type { JournalRecord } from './journal.js';
import type { ItemState } from './types.js';

const ROOT = 'https://pod.example/alice/';
const DOC = (name: string) => `${ROOT}creative-assets/2026/12/${name}`;
const PLACEHOLDER = 'data:image/svg+xml,placeholder';
const STATES: Record<string, ItemState> = {
  m_a: { kind: 'saved', descriptionUrl: DOC('a'), thumbnail: 'none' },
  m_b: { kind: 'saved', descriptionUrl: DOC('b'), thumbnail: 'none' },
  m_pending: { kind: 'pending', attempts: 0 },
  m_failed: { kind: 'failed', reason: 'store', attempts: 3 },
  m_skipped: { kind: 'skipped', reason: 'too-large' },
  m_deleted: { kind: 'skipped', reason: 'hosted-deleted' },
  m_bad: { kind: 'saved', descriptionUrl: 'https://elsewhere.example/x/a', thumbnail: 'none' },
};
const stateOf = (token: string) => STATES[token];
const nothing = () => undefined;

const base = (id: string, createdAt: number) => ({ id, sectionId: null, createdAt, tags: ['warm', 'dusk'], aspect: 1, rating: 3 });
const picture = (id: string, mediaId: string | null, n: number) => ({ ...base(id, n), kind: 'image', mediaId, src: 'https://cdn-2.fakeyou.com/x.png', naturalW: 640, naturalH: 480, caption: 'dusk light' });
const node = (id: string, extra: Record<string, unknown> & { kind: string }) => ({ id, parentId: null, x: 10, y: -20, width: 100, height: 80, rotation: 15, zIndex: 1, ...extra });

function fixture(): [BoardSnapshot, CanvasSnapshot] {
  const items: Record<string, Record<string, unknown> & { id: string; kind: string }> = {
    a: picture('a', 'm_a', 1),
    a2: picture('a2', 'm_a', 2),
    v: { ...base('v', 3), kind: 'video', mediaId: 'm_b', src: 'blob:x', naturalW: 1920, naturalH: 1080 },
    p: picture('p', 'm_pending', 4),
    f: picture('f', 'm_failed', 5),
    q: picture('q', 'm_unknown', 6),
    s: picture('s', 'm_skipped', 7),
    d: picture('d', 'm_deleted', 8),
    u: picture('u', null, 9),
    x: picture('x', 'm_bad', 10),
    t: { ...base('t', 11), kind: 'text', text: 'Warm evening light <b>bold</b>' },
    l: { ...base('l', 12), kind: 'link', url: 'https://example.org/ref?a=1', title: 'Ref', description: 'A reference', image: 'https://example.org/i.png' },
    l2: { ...base('l2', 13), kind: 'link', url: 'http://example.org/', title: '', description: '', image: null },
    c: { ...base('c', 14), kind: 'color', color: '#6384F4', sectionId: 's1' },
  };
  const board: BoardSnapshot = { id: 'b1', name: 'Colour studies', ownerId: 'u1', itemOrder: Object.keys(items), items, sections: [{ id: 's1', name: 'Palette', collapsed: true }, { id: 's2', name: 'Refs' }] };
  const canvas: CanvasSnapshot = {
    nodes: {
      g: node('g', { kind: 'group', childIds: ['n1', 'tx'] }),
      n1: node('n1', { kind: 'image', parentId: 'g', mediaId: 'm_a', src: '', naturalW: 1, naturalH: 1 }),
      tx: node('tx', { kind: 'text', parentId: 'g', text: 'note', fontSize: 24, color: '#FFFFFF' }),
      card: node('card', { kind: 'card', childIds: ['vn'], padding: 12, backgroundColor: '#FFF' }),
      vn: node('vn', { kind: 'video', parentId: 'card', mediaId: 'm_pending', src: '', naturalW: 1, naturalH: 1, muted: true, loop: false, autoplay: true }),
    },
    rootOrder: ['g', 'card'],
    viewport: { zoom: 1.5, pan: { x: -3, y: 4 } },
    canvasSize: { width: 800, height: 600 },
    gridSpacing: 32,
    snapEnabled: true,
  };
  return [board, canvas];
}

async function written(board = fixture()[0], canvas: CanvasSnapshot | null = fixture()[1], copyId: string | undefined = 'copy-0001') {
  const built = await buildPodBoardContent(board, canvas, stateOf, ROOT, copyId);
  if (!built.ok) throw new Error('refused');
  return { built, content: JSON.parse(built.json) as Record<string, unknown>, description: { schemaVersion: 'artcraft-mood-board/1', name: built.name, hasPart: built.hasPart } };
}

function parse(content: unknown, description: { schemaVersion?: string; name?: string; hasPart?: string[] }) {
  return parsePodBoardContent(content, description, ROOT);
}

function valid(result: ReturnType<typeof parse>): ValidatedPodBoard {
  if (!result.ok) throw new Error(result.reason);
  return result.board;
}

describe('round trip', () => {
  it('builds, parses, restores and builds again to the same JSON and members with no asset mirror', async () => {
    const { built, content, description } = await written();
    const local = toLocalBoard(valid(parse(content, description)), { boardId: 'local', ownerId: 'u1', placeholderSrc: PLACEHOLDER, hosted: nothing });
    const again = await buildPodBoardContent({ ...local.board }, local.canvas, nothing, ROOT, 'copy-0001');
    if (!again.ok) throw new Error('refused');
    expect(canonicalJson(JSON.parse(again.json))).toBe(canonicalJson(content));
    expect([...again.hasPart].sort()).toEqual([...built.hasPart].sort());
    expect(again.hash).toBe(built.hash);
  });

  it('keeps every pod reference, makes placeholders without a hosted twin and inert links', async () => {
    const { content, description } = await written();
    const local = toLocalBoard(valid(parse(content, description)), { boardId: 'local', ownerId: 'u1', placeholderSrc: PLACEHOLDER, hosted: nothing });
    const items = local.board.items;
    expect(items['a']).toMatchObject({ mediaId: null, src: PLACEHOLDER, podRef: { asset: `${DOC('a')}#it` } });
    expect(items['u']).toMatchObject({ podRef: { status: 'not-copied', reason: 'not-uploaded' } });
    expect(items['l']).toMatchObject({ inert: true, url: 'https://example.org/ref?a=1' });
    expect(local.canvas?.nodes['n1']).toMatchObject({ mediaId: null, src: PLACEHOLDER, podRef: { asset: `${DOC('a')}#it` } });
    expect(JSON.stringify(local)).not.toMatch(/m_a|m_b|cdn-2|blob:/);
    // a, a2 and n1 are one picture; v; the rest are never-saved slots.
    expect(local.report).toMatchObject({ texts: 1, links: 2, colours: 1, fromLibrary: 0, placeholders: 2 });
    expect(local.report.media).toBe(local.report.placeholders + local.report.neverSaved);
  });

  it('uses a hosted twin only for the asset it pairs with', async () => {
    const { content, description } = await written();
    const local = toLocalBoard(valid(parse(content, description)), {
      boardId: 'local', ownerId: 'u1', placeholderSrc: PLACEHOLDER,
      hosted: (asset, kind) => (asset === `${DOC('a')}#it` && kind === 'image' ? { token: 'm_twin', url: 'https://cdn.example/a.png' } : undefined),
    });
    expect(local.board.items['a']).toMatchObject({ mediaId: 'm_twin', src: 'https://cdn.example/a.png', podRef: { asset: `${DOC('a')}#it` } });
    expect(local.board.items['v']).toMatchObject({ mediaId: null });
    expect(local.report.fromLibrary).toBe(1);
  });
});

describe('keepLocalMedia (the pod’s version over a board that is still here)', () => {
  it('keeps pictures the pod copy has no file for, uploads included, and links that are the same as here', async () => {
    const [board, canvas] = fixture();
    const { content, description } = await written(board, canvas);
    const restored = toLocalBoard(valid(parse(content, description)), { boardId: 'b1', ownerId: 'u1', placeholderSrc: PLACEHOLDER, hosted: nothing });
    const here: BoardSnapshot = { ...board, items: { ...board.items,
      l2: { ...board.items['l2']!, url: 'http://example.org/another' },
      f: { ...board.items['f']!, kind: 'video' },
      q: { ...board.items['q']!, mediaId: null, src: PLACEHOLDER, podRef: { status: 'pending' } } } };
    const kept = keepLocalMedia(restored, { board: here, canvas });
    expect(kept.board.items['p']).toMatchObject({ mediaId: 'm_pending', src: 'https://cdn-2.fakeyou.com/x.png', caption: 'dusk light' });
    expect(kept.board.items['p']).not.toHaveProperty('podRef');
    expect(kept.board.items['u']).toMatchObject({ mediaId: null, src: 'https://cdn-2.fakeyou.com/x.png' });
    expect(kept.canvas!.nodes['vn']).toMatchObject({ mediaId: 'm_pending' });
    expect(kept.board.items['l']).not.toHaveProperty('inert');
    // On the pod: the pod's own picture. Another link, another kind of item, or an empty place here too: as the pod has it.
    for (const id of ['a', 'l2', 'f', 'q']) expect(kept.board.items[id]).toEqual(restored.board.items[id]);
    expect(kept.report.links).toBe(restored.report.links - 1);
    expect(kept.report.neverSaved).toBeLessThan(restored.report.neverSaved);
    // Saved from here as that very file: the library item stays, though the library was not asked.
    const paired = keepLocalMedia(restored, { board: here, canvas }, (mediaId) => (mediaId === 'm_a' ? `${DOC('a')}#it` : undefined));
    expect(paired.board.items['a']).toMatchObject({ mediaId: 'm_a', src: 'https://cdn-2.fakeyou.com/x.png', podRef: { asset: `${DOC('a')}#it` } });
    expect(paired.report).toMatchObject({ placeholders: restored.report.placeholders - 1, fromLibrary: restored.report.fromLibrary + 1 });
    // The restored board itself is not changed.
    expect(restored.board.items['p']).toHaveProperty('podRef');
  });
});

describe('parsePodBoardContent rejects the whole board', () => {
  type Mutate = (content: Record<string, any>) => void;
  const cases: [string, Mutate][] = [
    ['an unknown top-level key', (c) => { c.extra = 1; }],
    ['a malformed copy id', (c) => { c.copyId = 'x'; }],
    ['an unknown item key', (c) => { c.board.items.t.onclick = 'x'; }],
    ['a missing item key', (c) => { delete c.board.items.t.rating; }],
    ['an unknown node key', (c) => { c.canvas.nodes.tx.html = '<b>'; }],
    ['an unknown kind', (c) => { c.board.items.t.kind = 'embed'; }],
    ['an unknown pod shape', (c) => { c.board.items.u.pod = { status: 'saved' }; }],
    ['a javascript: link', (c) => { c.board.items.l.url = 'javascript:alert(1)'; }],
    ['a data: link image', (c) => { c.board.items.l.image = 'data:image/png;base64,AAAA'; }],
    ['a credentialed link', (c) => { c.board.items.l.url = 'https://user:pw@example.org/'; }],
    ['an over-long link', (c) => { c.board.items.l.url = `https://example.org/${'a'.repeat(2048)}`; }],
    ['a url() colour', (c) => { c.board.items.c.color = 'url(https://example.org/x)'; }],
    ['a named colour', (c) => { c.board.items.c.color = 'red'; }],
    ['a card colour with url()', (c) => { c.canvas.nodes.card.backgroundColor = 'url(x)'; }],
    ['an asset outside the root', (c) => { c.board.items.u.pod = { asset: 'https://evil.example/a#it' }; }],
    ['an asset without #it', (c) => { c.board.items.u.pod = { asset: DOC('z') }; }],
    ['an asset with a query', (c) => { c.board.items.u.pod = { asset: `${DOC('z')}?q=1#it` }; }],
    ['an item missing from itemOrder', (c) => { c.board.itemOrder.pop(); }],
    ['an itemOrder id with no item', (c) => { c.board.itemOrder.push('ghost'); }],
    ['a duplicate itemOrder id', (c) => { c.board.itemOrder[1] = c.board.itemOrder[0]; }],
    ['an item key that is not its id', (c) => { c.board.items.t.id = 'other'; }],
    ['a section that does not exist', (c) => { c.board.items.t.sectionId = 'nope'; }],
    ['a duplicate section id', (c) => { c.board.sections.push({ id: 's1', name: 'again' }); }],
    ['a bad id', (c) => { c.board.sections[0].id = 'a b'; }],
    ['a rating over 5', (c) => { c.board.items.t.rating = 6; }],
    ['a fractional rating', (c) => { c.board.items.t.rating = 1.5; }],
    ['a zero aspect', (c) => { c.board.items.t.aspect = 0; }],
    ['an infinite position', (c) => { c.canvas.nodes.g.x = 1e400; }],
    ['a zoom out of range', (c) => { c.canvas.viewport.zoom = 1000; }],
    // Numbers ArtCraft never writes (review findings 1 and 10): each would hang a view or saturate a counter.
    ['a sub-pixel grid spacing', (c) => { c.canvas.gridSpacing = 1e-12; }],
    ['a grid spacing below float resolution', (c) => { c.canvas.gridSpacing = 1e-300; }],
    ['a zero grid spacing', (c) => { c.canvas.gridSpacing = 0; }],
    ['a fractional grid spacing', (c) => { c.canvas.gridSpacing = 31.5; }],
    ['a huge grid spacing', (c) => { c.canvas.gridSpacing = 100_000; }],
    ['a zoom below the zoom control', (c) => { c.canvas.viewport.zoom = 0.01; }],
    ['a zoom above the zoom control', (c) => { c.canvas.viewport.zoom = 8.5; }],
    ['a pan that is not finite', (c) => { c.canvas.viewport.pan.x = 1e400; }],
    ['an item order number at the safe-integer limit', (c) => { c.board.items.t.createdAt = Number.MAX_SAFE_INTEGER; }],
    ['a fractional item order number', (c) => { c.board.items.t.createdAt = 1.5; }],
    ['a negative item order number', (c) => { c.board.items.t.createdAt = -1; }],
    ['a vanishing aspect', (c) => { c.board.items.t.aspect = 1e-300; }],
    ['an aspect past the library clamp', (c) => { c.board.items.t.aspect = 1e7; }],
    ['a negative font size', (c) => { c.canvas.nodes.tx.fontSize = -1; }],
    ['an infinite node size', (c) => { c.canvas.nodes.g.width = 1e400; }],
    ['a hosted media URL in a link that wrapped', (c) => { c.board.items.l.url = 'https://cdn.story\nteller.ai/media/x.png'; }],
    ['a huge card padding', (c) => { c.canvas.nodes.card.padding = 50_000; }],
    ['a fractional zIndex', (c) => { c.canvas.nodes.g.zIndex = 0.5; }],
    ['a negative zIndex', (c) => { c.canvas.nodes.g.zIndex = -1; }],
    ['a fractional canvas size', (c) => { c.canvas.canvasSize.width = 0.5; }],
    ['a natural size past any picture', (c) => { c.board.items.a.naturalW = 1e10; }],
    ['a childIds cycle', (c) => { c.canvas.nodes.n1.kind = 'group'; delete c.canvas.nodes.n1.naturalW; delete c.canvas.nodes.n1.naturalH; delete c.canvas.nodes.n1.pod; c.canvas.nodes.n1.childIds = ['g']; }],
    ['a parent cycle', (c) => { c.canvas.nodes.g.parentId = 'n1'; }],
    ['a parent that does not exist', (c) => { c.canvas.nodes.tx.parentId = 'ghost'; }],
    ['a rootOrder id with no node', (c) => { c.canvas.rootOrder.push('ghost'); }],
    ['a link address with surrounding space', (c) => { c.board.items.l.url = ' https://example.org/ '; }],
    // Shapes ArtCraft never writes (review findings 2 and 6): the canvas must be one tree.
    ['a child that is also a root', (c) => { c.canvas.nodes.tx.parentId = null; c.canvas.rootOrder.push('tx'); }],
    ['a child listed by two containers', (c) => { c.canvas.nodes.card.childIds.push('tx'); }],
    ['a parent that does not list its child', (c) => { c.canvas.nodes.g.childIds = ['n1']; }],
    ['a child whose parentId names another node', (c) => { c.canvas.nodes.tx.parentId = 'card'; }],
    ['a root missing from rootOrder', (c) => { c.canvas.rootOrder = ['g']; }],
    ['a child listed in rootOrder', (c) => { c.canvas.rootOrder.push('n1'); }],
    ['a parent that is not a container', (c) => { c.canvas.nodes.g.childIds = ['n1']; c.canvas.nodes.tx.parentId = 'n1'; }],
    ['a hosted media URL in text', (c) => { c.board.items.t.text = 'see https://cdn.storyteller.ai/m/1.png'; }],
    ['a hosted media URL in a tag', (c) => { c.board.items.t.tags = ['cdn-2.fakeyou.com/media/x']; }],
    ['an array where an object belongs', (c) => { c.board.items = []; }],
    ['a nested value where a string belongs', (c) => { c.board.items.t.text = { nested: [] }; }],
  ];
  it.each(cases)('%s', async (_, mutate) => {
    const { content, description } = await written();
    mutate(content);
    expect(parse(content, description)).toEqual({ ok: false, reason: 'invalid' });
  });

  it.each<[string, number, Mutate]>([
    ['name', 200, (c) => { c.board.name = 'n'.repeat(201); }],
    ['text', 20_000, (c) => { c.board.items.t.text = 't'.repeat(20_001); }],
    ['caption', 2000, (c) => { c.board.items.a.caption = 'c'.repeat(2001); }],
    ['tag', 100, (c) => { c.board.items.t.tags = ['g'.repeat(101)]; }],
    ['tags', 50, (c) => { c.board.items.t.tags = Array.from({ length: 51 }, (_, i) => `t${i}`); }],
    ['link title', 500, (c) => { c.board.items.l.title = 'x'.repeat(501); }],
    ['link description', 2000, (c) => { c.board.items.l.description = 'x'.repeat(2001); }],
    ['section name', 200, (c) => { c.board.sections[0].name = 's'.repeat(201); }],
  ])('one over the %s cap (%i)', async (_, __, mutate) => {
    const { content, description } = await written();
    mutate(content);
    const result = parse(content, description);
    expect(result.ok).toBe(false);
  });

  it('one over the item, node and section counts', async () => {
    const many = <T,>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const items = Object.fromEntries(many(2001, (i) => [`t${i}`, { id: `t${i}`, kind: 'text', text: '', sectionId: null, createdAt: i, tags: [], aspect: 1, rating: 0 }]));
    const board: BoardSnapshot = { id: 'b', name: 'Big', itemOrder: Object.keys(items), items, sections: [] };
    const big = await written(board, null);
    expect(parse(big.content, big.description)).toEqual({ ok: false, reason: 'invalid' });
    const nodes = Object.fromEntries(many(2001, (i) => [`n${i}`, node(`n${i}`, { kind: 'text', text: '', fontSize: 1, color: '#FFF' })]));
    const wide = await written({ ...board, itemOrder: [], items: {} }, { nodes, rootOrder: Object.keys(nodes) });
    expect(parse(wide.content, wide.description)).toEqual({ ok: false, reason: 'invalid' });
    const sections = many(201, (i) => ({ id: `s${i}`, name: '' }));
    const tall = await written({ ...board, itemOrder: [], items: {}, sections }, null);
    expect(parse(tall.content, tall.description)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('a deeply nested value without overflowing the stack', async () => {
    const { content, description } = await written();
    let deep: unknown = 'x';
    for (let i = 0; i < 200_000; i++) deep = [deep];
    content['board'] = { ...(content['board'] as object), items: { t: deep } };
    expect(parse(content, description)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('a wrong or missing format, in either half', async () => {
    const { content, description } = await written();
    expect(parse({ ...content, schemaVersion: 'artcraft-mood-board/2' }, description)).toEqual({ ok: false, reason: 'format' });
    expect(parse(content, { ...description, schemaVersion: undefined })).toEqual({ ok: false, reason: 'format' });
    const { schemaVersion: _, ...withoutFormat } = content;
    expect(parse(withoutFormat, description)).toEqual({ ok: false, reason: 'format' });
  });

  it('a JSON and description that disagree', async () => {
    const { content, description } = await written();
    expect(parse(content, { ...description, name: 'Renamed elsewhere' })).toEqual({ ok: false, reason: 'mismatch' });
    expect(parse(content, { ...description, hasPart: [...description.hasPart, `${DOC('other')}#it`] })).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('accepts the edges of every numeric range ArtCraft writes', async () => {
    const { content, description } = await written();
    const c = content as Record<string, any>;
    c.canvas.gridSpacing = 4;
    c.canvas.viewport.zoom = 0.1;
    c.canvas.canvasSize = { width: 0, height: 0 };
    c.board.items.t.createdAt = 2 ** 42;
    c.board.items.t.aspect = 0.62;
    c.canvas.nodes.tx.fontSize = 0.5;
    c.canvas.nodes.g.rotation = -540;
    expect(parse(content, description).ok).toBe(true);
    c.canvas.gridSpacing = 512;
    c.canvas.viewport.zoom = 8;
    expect(parse(content, description).ok).toBe(true);
  });

  it('accepts the text people write: lines, tabs, right-to-left words and marks in notes', async () => {
    const { content, description } = await written();
    const c = content as Record<string, any>;
    c.board.items.t.text = 'first line\r\nsecond\tcolumn \u05E9\u05DC\u05D5\u05DD \u2067\u0645\u0631\u062D\u0628\u0627\u2069 \u200F';
    c.board.items.a.caption = 'caption\nwith a line';
    c.board.items.t.tags = ['\u05E9\u05DC\u05D5\u05DD', 'caf\u00E9'];
    c.board.sections[0].name = 'Palette \u200E\u05D0';
    expect(parse(content, description).ok).toBe(true);
  });

  // Delta review at 60244d0, finding 1: what ArtCraft's own actions store must come back. Each board is
  // built by the writer, so the description matches; the values are the ones the review found.
  it.each<[string, (board: BoardSnapshot, canvas: CanvasSnapshot) => void]>([
    ['a canvas node resized past its opposite edge (negative size)', (_, c) => { Object.assign(c.nodes['card']!, { width: -120, height: -80.5, rotation: -180 }); }],
    ['text in a group scaled down twice, and one scaled up past 4000', (_, c) => { c.nodes['tx']!['fontSize'] = 24 * 0.05 * 0.05; c.nodes['card']!['padding'] = 12; c.nodes['vn']!['width'] = 1e7; }],
    ['a zero font size and a rotation added up by ungrouping', (_, c) => { c.nodes['tx']!['fontSize'] = 0; c.nodes['g']!['rotation'] = 7200 + 15; }],
    ['positions and a pan far out', (_, c) => { c.nodes['g']!['x'] = 3e9; c.viewport = { zoom: 0.1, pan: { x: -4e9, y: 2e9 } }; }],
    ['a thin banner picture (1920 by 10) and a tall one (10 by 1920)', (b) => { Object.assign(b.items['a']!, { naturalW: 1920, naturalH: 10, aspect: 10 / 1920 }); Object.assign(b.items['a2']!, { naturalW: 10, naturalH: 1920, aspect: 192 }); }],
    ['a name pasted with embedding marks, a tab and isolates', (b) => { b.name = '\u202Aboard\u202C\tname \u2068\u05D0\u2069'; }],
    ['a section name with right-to-left embedding', (b) => { (b.sections as { name: string }[])[0]!.name = '\u202B\u05E9\u05DC\u05D5\u05DD\u202C'; }],
    ['a tag with an isolate and a C1 control', (b) => { b.items['t']!['tags'] = ['\u2068warm\u2069', 'a\u0085b']; }],
    ['a pasted link that wrapped a line, and one with a tab', (b) => { b.items['l']!['url'] = 'https://example.org/a\nb'; b.items['l2']!['url'] = 'https://exa\tmple.org/'; }],
    ['control characters in a note, a caption and a canvas text', (b, c) => { b.items['t']!['text'] = 'a\u0000b\u001b[31m'; b.items['a']!['caption'] = 'x\u0007'; c.nodes['tx']!['text'] = '\u001b'; }],
  ])('accepts what ArtCraft can store: %s', async (_, change) => {
    const [board, canvas] = fixture();
    change(board, canvas);
    const { content, description } = await written(board, canvas);
    expect(parse(content, description).ok).toBe(true);
  });

  it('makes one-line fields plain when the board enters this computer, and keeps notes as they are', async () => {
    const [board] = fixture();
    board.name = '\u202Egnp.tac\tboard';
    (board.sections as { name: string }[])[0]!.name = 'a\u2066b\u2069';
    board.items['t']!['tags'] = ['\u202Ewarm'];
    board.items['t']!['text'] = 'keep \u202E this';
    board.items['l']!['title'] = 'two\nlines';
    const { content, description } = await written(board, null);
    const local = toLocalBoard(valid(parse(content, description)), { boardId: 'local', ownerId: 'u1', placeholderSrc: PLACEHOLDER, hosted: nothing });
    expect(local.board.name).toBe('gnp.tac board');
    expect(local.board.sections[0]!.name).toBe('ab');
    expect(local.board.items['t']).toMatchObject({ tags: ['warm'], text: 'keep \u202E this' });
    expect(local.board.items['l']).toMatchObject({ title: 'two lines' });
  });

  it('accepts a board with no canvas and no copy id', async () => {
    const { content, description } = await written(fixture()[0], null, undefined);
    expect(parse(content, description).ok).toBe(true);
  });
});

describe('ids that are object machinery (review finding 5)', () => {
  /** Re-keys an entry of a parsed record under `key`, as `JSON.parse` would make it (an own key). */
  const rekey = (record: Record<string, any>, from: string, key: string) => {
    const entry = { ...record[from], id: key };
    delete record[from];
    Object.defineProperty(record, key, { value: entry, enumerable: true, configurable: true, writable: true });
  };

  it.each(['__proto__', 'constructor', 'prototype'])('refuses %s as a node, item or section id, and as a copy id', async (key) => {
    const cases: ((c: Record<string, any>) => void)[] = [
      (c) => { rekey(c.canvas.nodes, 'card', key); c.canvas.rootOrder = c.canvas.rootOrder.map((id: string) => (id === 'card' ? key : id)); c.canvas.nodes.vn.parentId = key; },
      (c) => { rekey(c.board.items, 't', key); c.board.itemOrder = c.board.itemOrder.map((id: string) => (id === 't' ? key : id)); },
      (c) => { c.board.sections[1].id = key; },
      (c) => { c.copyId = key; },
    ];
    for (const mutate of cases) {
      const { content, description } = await written();
      mutate(content);
      expect(parse(content, description)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('refuses a node keyed __proto__ in JSON text, rather than dropping it', async () => {
    const { content, description } = await written();
    // A root text node no other entry names: a map that dropped it would see a consistent tree.
    const extra = JSON.stringify({ id: '__proto__', kind: 'text', parentId: null, x: 0, y: 0, width: 10, height: 10, rotation: 0, zIndex: 0, text: 'kept', fontSize: 24, color: '#FFFFFF' });
    const text = JSON.stringify(content).replace('"nodes":{', `"nodes":{"__proto__":${extra},`);
    const parsed = JSON.parse(text) as Record<string, any>;
    expect(Object.prototype.hasOwnProperty.call(parsed.canvas.nodes, '__proto__')).toBe(true);
    expect(parse(parsed, description)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('the canvas tree check', () => {
  /** Layers of `width` groups, each listing every group of the next layer (review finding 2). */
  function layered(width: number, layers: number): Record<string, Record<string, unknown>> {
    const nodes: Record<string, Record<string, unknown>> = {};
    for (let layer = 0; layer < layers; layer++) {
      for (let i = 0; i < width; i++) {
        const childIds = layer + 1 < layers ? Array.from({ length: width }, (_, j) => `g${layer + 1}_${j}`) : [];
        nodes[`g${layer}_${i}`] = node(`g${layer}_${i}`, { kind: 'group', childIds });
      }
    }
    return nodes;
  }
  const asTree = (nodes: Record<string, Record<string, unknown>>) =>
    new Map<string, TreeNode>(Object.entries(nodes).map(([id, n]) => [id, { parentId: n['parentId'] as string | null, childIds: n['childIds'] as string[] | undefined }]));
  const size = (nodes: Record<string, Record<string, unknown>>) =>
    Object.values(nodes).reduce((total, n) => total + 1 + ((n['childIds'] as string[] | undefined)?.length ?? 0), 0);

  it('refuses a board whose containers share children, after work linear in its size', async () => {
    const nodes = layered(30, 8);
    const { content, description } = await written();
    (content as Record<string, any>).canvas.nodes = nodes;
    (content as Record<string, any>).canvas.rootOrder = [];
    expect(parse(content, description)).toEqual({ ok: false, reason: 'invalid' });
    const checked = checkCanvasTree(asTree(nodes), [], RESTORE_LIMITS.depth);
    expect(checked.ok).toBe(false);
    expect(checked.steps).toBeLessThanOrEqual(size(nodes));
  });

  it('accepts the deepest and the widest tree ArtCraft can write, after work linear in its size', () => {
    // A chain of RESTORE_LIMITS.depth groups under one root, and a root group with 1,990 children.
    const nodes: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i <= RESTORE_LIMITS.depth; i++) {
      nodes[`d${i}`] = node(`d${i}`, { kind: 'group', parentId: i === 0 ? null : `d${i - 1}`, childIds: i < RESTORE_LIMITS.depth ? [`d${i + 1}`] : [] });
    }
    const wide = Array.from({ length: 1990 }, (_, i) => `w${i}`);
    nodes['wide'] = node('wide', { kind: 'group', childIds: wide });
    for (const id of wide) nodes[id] = node(id, { kind: 'text', parentId: 'wide', text: '', fontSize: 24, color: '#FFF' });
    const checked = checkCanvasTree(asTree(nodes), ['d0', 'wide'], RESTORE_LIMITS.depth);
    expect(checked.ok).toBe(true);
    expect(checked.steps).toBeLessThanOrEqual(3 * size(nodes));
    // One level deeper is refused.
    nodes[`d${RESTORE_LIMITS.depth}`]!['childIds'] = ['extra'];
    nodes['extra'] = node('extra', { kind: 'group', parentId: `d${RESTORE_LIMITS.depth}`, childIds: [] });
    expect(checkCanvasTree(asTree(nodes), ['d0', 'wide'], RESTORE_LIMITS.depth).ok).toBe(false);
  });

  it('refuses a cycle that never reaches a root', () => {
    const tree = new Map<string, TreeNode>([
      ['a', { parentId: 'b', childIds: ['b'] }],
      ['b', { parentId: 'a', childIds: ['a'] }],
    ]);
    expect(checkCanvasTree(tree, [], RESTORE_LIMITS.depth).ok).toBe(false);
  });
});

describe('pairedHostedTokens', () => {
  const account = { webId: `${ROOT}profile/card#me`, username: 'alice' };
  const rec = (token: string, state: JournalRecord['state'], descriptionUrl?: string, who = account): JournalRecord =>
    ({ ...who, token, state, attempts: 0, ...(descriptionUrl ? { descriptionUrl } : {}) }) as JournalRecord;

  it('pairs only saved records of the signed-in account, the lowest token for a shared copy', () => {
    const pairs = pairedHostedTokens([
      rec('m_2', 'saved', DOC('a')),
      rec('m_1', 'saved', DOC('a')),
      rec('m_3', 'pending', DOC('b')),
      rec('m_4', 'saved', DOC('c'), { webId: account.webId, username: 'bob' }),
      rec('m_5', 'removing', DOC('d')),
      rec('m_6', 'saved', 'not a url'),
    ], account);
    expect([...pairs]).toEqual([[`${DOC('a')}#it`, 'm_1']]);
  });
});

// Compile-time guarantees: unchecked pod data cannot be turned into a local board.
export function compileTimeChecks(raw: Record<string, unknown>) {
  // @ts-expect-error a raw record is not a ValidatedPodBoard
  toLocalBoard(raw, { boardId: 'b', ownerId: 'o', placeholderSrc: '', hosted: nothing });
}
