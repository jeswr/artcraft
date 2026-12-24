// AUTHORED-BY Claude Opus 5.6
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { openSceneRecords } from './scene-records.js';

vi.stubGlobal('IDBKeyRange', IDBKeyRange);

it('keeps the records of each account apart, and forgets only the one it is asked to', async () => {
  const factory = new IDBFactory();
  const mine = await openSceneRecords({ webId: 'https://a.example/#me', ownerId: 'u1' }, factory);
  const theirs = await openSceneRecords({ webId: 'https://a.example/#me', ownerId: 'u2' }, factory);
  expect(await mine.load()).toEqual({ listed: false, scenes: new Map() });
  await mine.put('m_1', { state: 'copied', revision: 'r', hash: 'h' });
  await mine.setListed();
  await theirs.put('m_1', { state: 'left' });
  expect(await mine.load()).toEqual({ listed: true, scenes: new Map([['m_1', { state: 'copied', revision: 'r', hash: 'h' }]]) });
  await mine.clear();
  expect(await mine.load()).toEqual({ listed: false, scenes: new Map() });
  expect(await theirs.load()).toEqual({ listed: false, scenes: new Map([['m_1', { state: 'left' }]]) });
});
